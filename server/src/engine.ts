import { askClaudeJson } from './claude.js';
import { config, hasClaude, hasStt } from './config.js';
import { overlap, strongHits } from './match.js';
import { composeSay, decideReply, FALLBACK_SAY, fitSay, isWrapUp, matchReply, MAX_SAY_WORDS, replyViolations, type ReplyHit } from './reply.js';
import { aimAsk, aimsOf, asksForDeclined, nextAim } from './aims.js';
import { AudioChunker, MIN_CLEAR_SPEECH_TO_SEND_MS, transcribe, type MicLog, type Utterance } from './stt.js';
import { meetings, newId, save, sessions } from './store.js';
import { buildSttPrompt, echoOfClient, mergeText, shouldMerge, sttHeader, type MeChunk } from './transcript.js';
import {
  buildPracticePrompt, DEFAULT_PERSONA, estimatedSpeechMs, MicGate, MUTE_TAIL_MS, practiceDue, PRACTICE_SYSTEM, scriptedLine,
  type Stage,
} from './practice.js';
import type { Line, Meeting, ReplySource, Session, Speaker } from './types.js';
import { generateFollowUp } from './followup.js';

// The live lens shows two things: what the client just said (THEM) and one
// suggested reply (SAY). Everything else (points, notes, objections, talk time)
// is tracked quietly here and only shown in the after-call report.

interface Runtime {
  chunker: AudioChunker;
  sttChain: Promise<void>;
  sttPending: number; // chunks sent to speech-to-text and not back yet
  replySeq: number; // bumps on every client line; stale Claude replies are dropped
  lastMe: MeChunk | null; // for joining "me" chunks split by a short pause
  lastVoicedAt: number; // wall clock of the last mic frame inside speech
  lastMeLineAt: number; // wall clock of the last "me" line
  gate: MicGate; // mutes the mic while the practice client's voice plays
  practiceTimer?: ReturnType<typeof setInterval>;
  practiceBusy: boolean;
}

const runtimes = new Map<string, Runtime>();

/** Mic debug output. Drops always print; per-second levels only with MIC_DEBUG=1. */
const micLog: MicLog = (kind, msg) => {
  if (kind === 'drop' || config.micDebug) console.log(`[mic] ${kind === 'drop' ? 'DROP ' : ''}${msg}`);
};

function rt(id: string): Runtime {
  let r = runtimes.get(id);
  if (!r) {
    r = {
      chunker: new AudioChunker(config.micUnknownAs, micLog),
      sttChain: Promise.resolve(),
      sttPending: 0,
      replySeq: 0,
      lastMe: null,
      lastVoicedAt: 0,
      lastMeLineAt: 0,
      gate: new MicGate((msg) => console.log(`[mic] ${msg}`)),
      practiceBusy: false,
    };
    runtimes.set(id, r);
  }
  return r;
}

const log = (...a: unknown[]) => console.log('[closer]', ...a);
const isClient = (l: Line) => l.speaker !== 'me'; // "them" or unknown "?"

// ---------- lifecycle ----------

export function startSession(meeting: Meeting): Session {
  const live = sessions.live();
  if (live) {
    live.status = 'done';
    live.endedAt = Date.now();
    const old = runtimes.get(live.id);
    if (old?.practiceTimer) clearInterval(old.practiceTimer);
    runtimes.delete(live.id);
  }
  const s: Session = {
    id: newId('s'),
    meetingId: meeting.id,
    status: 'live',
    startedAt: Date.now(),
    transcript: [],
    coveredPointIds: [],
    surfacedNoteIds: [],
    handledObjectionIds: [],
    replyHistory: [],
    reply: null,
    flags: [],
    talkMs: { me: 0, them: 0 },
  };
  sessions.add(s);
  const r = rt(s.id);
  r.practiceTimer = setInterval(() => practiceTick(s), 250);
  log('session started', s.id, meeting.title);
  return s;
}

export async function endSession(s: Session) {
  if (s.status !== 'live') return;
  s.status = 'ending';
  const r = rt(s.id);
  if (r.practiceTimer) clearInterval(r.practiceTimer);
  r.replySeq++; // ignore any reply still being written
  const tail = r.chunker.flush(); // speech still in the buffer when the call ends
  s.talkMs = { ...r.chunker.talkMs };
  if (tail && hasStt()) enqueueTranscription(s, tail);
  await r.sttChain.catch(() => {});
  s.endedAt = Date.now();
  const m = meetings.get(s.meetingId);
  try {
    s.followup = m ? await generateFollowUp(m, s) : undefined;
  } catch (e) {
    log('follow-up failed', e);
    s.error = String(e);
  }
  s.status = 'done';
  runtimes.delete(s.id);
  save();
}

// ---------- input ----------

export function ingestAudio(s: Session, bytes: Buffer, role: 'self' | 'other' | 'unknown') {
  if (s.status !== 'live') {
    micLog('drop', `dropped ${Math.round(bytes.byteLength / 32)} ms of audio: arrived after the call ended (${s.status})`);
    return;
  }
  const r = rt(s.id);
  // Practice mode: the client's voice is playing through the speakers. Not "me", and it must
  // not reach the chunker, or the noise floor would learn the voice and hide the user.
  if (!r.gate.admit(Date.now(), Math.round(bytes.byteLength / 32))) return;
  const ready = r.chunker.push(bytes, role);
  if (r.chunker.inSpeech) r.lastVoicedAt = Date.now();
  s.talkMs = { ...r.chunker.talkMs };
  if (!hasStt()) return;
  for (const u of ready) enqueueTranscription(s, u);
}

function enqueueTranscription(s: Session, u: Utterance) {
  const r = rt(s.id);
  if (u.strongVoicedMs < MIN_CLEAR_SPEECH_TO_SEND_MS) {
    micLog('drop', `dropped ${Math.round(u.pcm.length / 16)} ms chunk: only ${u.strongVoicedMs} ms of clear speech (needs ${MIN_CLEAR_SPEECH_TO_SEND_MS}), not worth sending`);
    return;
  }
  const m = meetings.get(s.meetingId);
  r.sttPending++;
  r.sttChain = r.sttChain.then(async () => {
    try {
      const prompt = m ? buildSttPrompt(m, s.transcript) : undefined;
      // Echo check only against the meeting header: repeating your own earlier words is fine.
      const echoGuard = m ? sttHeader(m) : undefined;
      const text = await transcribe(u.pcm, { prompt, echoGuard, clearSpeechMs: u.strongVoicedMs, voicedMs: u.voicedMs, log: micLog });
      if (!text) return;
      if (u.speaker === 'me') {
        const echo = echoOfClient(text, s.transcript);
        if (echo) return micLog('drop', `dropped "me" transcript "${text}": ${echo}`);
      }
      if (shouldMerge(s.transcript, r.lastMe, u)) {
        const line = s.transcript[r.lastMe!.lineIndex];
        line.text = mergeText(line.text, text);
        r.lastMe!.endMs = u.endMs;
        r.lastMeLineAt = Date.now();
        log(`me (joined): ${line.text}`);
        if (m) trackInBackground(m, s, line);
        save();
        return;
      }
      addLine(s, u.speaker, text);
      r.lastMe = u.speaker === 'me' ? { lineIndex: s.transcript.length - 1, endMs: u.endMs } : null;
    } catch (e) {
      micLog('drop', `dropped ${Math.round(u.pcm.length / 16)} ms chunk: speech-to-text failed: ${String(e).slice(0, 200)}`);
      s.error = String(e);
    } finally {
      r.sttPending--;
    }
  });
}

export function addLine(s: Session, speaker: Speaker, text: string, opts: { bot?: boolean } = {}) {
  if (s.status !== 'live' && s.status !== 'ending') return;
  const line: Line = { t: Date.now() - s.startedAt, speaker, text: text.trim(), ...(opts.bot ? { bot: true } : {}) };
  if (!line.text) return;
  s.transcript.push(line);
  const r = runtimes.get(s.id);
  if (r) {
    if (speaker === 'me') r.lastMeLineAt = Date.now();
    else r.lastMe = null; // a client line ends any "me" sentence in progress
  }
  log(`${speaker}: ${line.text}`);
  const m = meetings.get(s.meetingId);
  if (!m) return;
  trackInBackground(m, s, line);
  if (isClient(line) && s.status === 'live') respondTo(m, s, s.transcript.length - 1);
  save();
}

export function flagMoment(s: Session) {
  const last = s.transcript.slice(-2).map((l) => l.text).join(' ');
  s.flags.push({ t: Date.now() - s.startedAt, text: last || '(flagged moment)' });
  save();
}

// ---------- background tracking (shown after the call) ----------

function trackInBackground(m: Meeting, s: Session, line: Line) {
  if (line.speaker === 'them') return;
  // Pitch points the user has made (judged on the last few lines, so split sentences count).
  const context = s.transcript.slice(-3).map((l) => l.text).join(' ');
  for (const p of m.points) {
    if (!s.coveredPointIds.includes(p.id) && overlap(p.text, context) >= 0.4) s.coveredPointIds.push(p.id);
  }
  // Pre-call notes the user has brought up themselves.
  if (line.speaker === 'me') {
    for (const n of m.notes) {
      if (s.surfacedNoteIds.includes(n.id)) continue;
      if (overlap(n.text, line.text) >= 0.5 || strongHits(n.text, line.text).length >= 2) s.surfacedNoteIds.push(n.id);
    }
  }
}

// ---------- one suggested reply per client line ----------

function setReply(s: Session, lineIndex: number, source: ReplySource, text: string, ref?: string) {
  const reply = { id: newId('r'), source, text: fitSay(text), ref, lineIndex, t: Date.now() };
  s.reply = reply;
  s.replyHistory.push(reply);
  if (source === 'objection' && ref && !s.handledObjectionIds.includes(ref)) s.handledObjectionIds.push(ref);
  log(`SAY [${source}] ${reply.text}`);
}

function respondTo(m: Meeting, s: Session, lineIndex: number) {
  const r = rt(s.id);
  const seq = ++r.replySeq;
  const line = s.transcript[lineIndex];
  const usedNotes = new Set(s.replyHistory.filter((x) => x.source === 'note' && x.ref).map((x) => x.ref!));

  // Next steps / wrap-up: ask for the next aim not yet achieved, word for word. No Claude needed.
  // Never re-ask a declined aim; with none open, aimAsk('') asks what a good next step would be.
  if (isWrapUp(line.text)) return setReply(s, lineIndex, 'goal', aimAsk(nextAim(m, s) ?? ''));

  // Demo mode: the keyword playbook is all we have, notes included.
  if (!hasClaude()) {
    const hit = matchReply(m, line.text, { notes: true, usedNoteIds: usedNotes });
    if (hit) return setReply(s, lineIndex, hit.source, hit.text, hit.ref);
    return setReply(s, lineIndex, 'fallback', FALLBACK_SAY);
  }

  // Claude on: objection counters and FAQ answers are the user's own words, so they show
  // instantly. Notes are never keyword-matched here; Claude decides if one truly fits.
  const hit = matchReply(m, line.text, { notes: false });
  if (hit) setReply(s, lineIndex, hit.source, hit.text, hit.ref);
  else s.reply = null; // lens shows "SAY: ..." while Claude writes

  void (async () => {
    try {
      let out = await claudeReply(m, s, lineIndex, hit, usedNotes);
      if (seq !== r.replySeq || s.status !== 'live') return; // client spoke again or call ended
      log(`claude: client asks "${out.clientAsks}" | ${out.angle} | playbook answers it: ${out.playbookAnswersIt}`);
      // No promises, dates or invented facts. One rewrite with the problem named, then drop it.
      const sources = { knowledge: knowledgeText(m), call: callText(s) };
      let bad = replyViolations(out.say, sources);
      if (bad.length) {
        log(`claude reply rejected (${bad.join('; ')}): "${out.say}"`);
        out = await claudeReply(m, s, lineIndex, hit, usedNotes,
          `YOUR LAST REPLY WAS REJECTED: "${out.say}" (${bad.join('; ')}). Write it again without that: answer only from the knowledge base, use an honest bridge for what it doesn't cover, and end by moving toward the next aim.`);
        if (seq !== r.replySeq || s.status !== 'live') return;
        bad = replyViolations(out.say, sources);
        if (bad.length) {
          log(`claude reply rejected again (${bad.join('; ')}): "${out.say}"`);
          out.say = '';
        } else log(`claude rewrite ok: "${out.say}"`);
      }
      const decision = decideReply(hit, out);
      if (decision === 'fallback') setReply(s, lineIndex, 'fallback', FALLBACK_SAY);
      else if (decision === 'replace' && fitSay(out.say) !== s.reply?.text) {
        // Claude's reply for this same line replaces the instant keyword one.
        setReply(s, lineIndex, out.noteId ? 'note' : 'claude', out.say, out.noteId);
      }
    } catch (e) {
      log('reply error', String(e));
      if (seq === r.replySeq && !s.reply) setReply(s, lineIndex, 'fallback', FALLBACK_SAY);
    }
    save();
  })();
}

interface ClaudeSayReply {
  answer?: string;
  nudge?: string;
  aims_met?: number[];
  aims_declined?: number[];
  client_asks?: string;
  playbook_answers_it?: boolean;
  their_gain?: string;
  proof?: string;
  say?: string;
  note_id?: string | null;
  covered_points?: string[];
  notes_brought_up?: string[];
}

const SAY_SYSTEM = `You are a top sales closer whispering into the user's ear during a live call or pitch. The user wears smart glasses with a tiny screen. When the client speaks, you give the user the exact words to say back, out loud, right now. These instructions are not facts about the user's product: product facts come only from the KNOWLEDGE BASE and transcript in the message.

"me" is the user, "them" is the client, "?" is unknown (usually the client).

Return ONLY a JSON object:
{"client_asks": "...", "playbook_answers_it": true|false, "their_gain": "...", "proof": "...", "answer": "...", "nudge": "...", "note_id": id or null, "aims_met": [aim numbers], "aims_declined": [aim numbers], "covered_points": [ids], "notes_brought_up": [ids]}

client_asks: in under 10 words, what the client actually wants to know or is pushing back on in CLIENT JUST SAID. If they ask a question, it's that question (e.g. "is the market big enough").

playbook_answers_it: only when a PLAYBOOK REPLY is shown. true only if its fact directly answers client_asks. A reply about a different concern in the same line is false: for "nobody wears glasses, isn't the market tiny?" the question is market size, so a counter about glasses is false. No PLAYBOOK REPLY: false.

their_gain: in under 8 words, what the CLIENT gets out of the answer, in their terms (time, money, risk, returns, deals), not what the product does.

proof: the ONE knowledge-base fact that proves their_gain best, copied short. A number beats a description. Empty if none fits.

The reply the user says is "answer" followed by "nudge" (shown together on the lens, max ${MAX_SAY_WORDS} words in total):
- answer (max 8 words, one sentence): answers what they actually asked, using ONLY the knowledge base: lead with their_gain, back it with the proof. Never recite a feature list. If the knowledge base doesn't have it, an honest bridge to the closest known fact.
- nudge (max 6 words, a question): moves toward the NEXT AIM. Ask for the meeting or the commitment, or ask the question the aim needs answered ("Worth a partner meeting next week?", "Who signs off on a check this size?"). Always write one; vary it, don't repeat the same nudge twice in a row.
- Objection: the answer acknowledges in a word or two, reframes to what they care about and proves it with one fact; then the nudge.
- Sound like a confident person talking: plain spoken English, contractions, no jargon, no hype words, no emojis, no quotes, no lead-in like "Say:".
- Count the words.
- Example, if the knowledge base says owners save 6 hours a week and the next aim is a demo: they ask "why would an owner switch from a spreadsheet?" -> answer "Owners get 6 hours a week back.", nudge "Want to see a rota built live?" Not: "It builds the rota in two minutes from sales forecasts."
- If the client asks about next steps or is wrapping up, the nudge asks for the NEXT AIM directly. Never offer something else instead.
- If CLIENT JUST SAID refuses or puts off the NEXT AIM ("too early for a ticket", "not ready to commit", "let's not book anything yet"), don't push it: acknowledge in the answer, put it in aims_declined, and nudge toward the THEN aim instead. Never ask again for an aim marked (declined).

Facts (strict):
- Only state facts in the KNOWLEDGE BASE (pitch points, objection counters, FAQ, pre-call notes) or what the user ("me") said in this call. Nothing else: no extra plans, uses of money, hiring, features, customers, numbers, timelines. A short true reply beats a fuller invented one.
- Never state the user's traction, customers, revenue, funding, team or company stage unless the knowledge base or the user said it. What the client claims about the user is not a fact.

No promises (strict):
- Never commit the user to anything: no deadlines or dates ("by Friday", "tomorrow", "next week"), no deliverables ("I'll send", "I'll share", "we'll get you"), no discounts, free trials, refunds or guarantees, no follow-ups. Only the AIMS may be asked for, as a question.
- If the answer isn't in the knowledge base, give an honest bridge and pivot to what is known: "Don't have that split on hand, but growth is 18% a month." Never "I'll follow up on that".

- Pre-call notes: use one only if it truly fits what the client is talking about right now. A shared word is not enough (e.g. "first ten customers" has nothing to do with "privacy-first tools"). If you use one, work it in naturally and set note_id to its id. Otherwise note_id is null. Never use a note marked (already suggested).

aims_declined: numbers of the AIMS the client has clearly refused or put off (including in CLIENT JUST SAID). Not achieved ones they simply haven't answered yet.
aims_met: numbers of the AIMS the conversation has clearly achieved so far: the client agreed or committed to it, or for an aim to learn something, the client has actually told the user. Include ones achieved earlier. Unsure: leave it out.
covered_points: ids of pitch points the user ("me") has clearly made anywhere in the transcript.
notes_brought_up: ids of pre-call notes the user ("me") has clearly brought up.`;

async function claudeReply(
  m: Meeting,
  s: Session,
  lineIndex: number,
  shown: ReplyHit | null,
  usedNotes: ReadonlySet<string>,
  retryNote = '',
): Promise<{ say: string; noteId?: string; playbookAnswersIt: boolean; clientAsks: string; angle: string }> {
  const line = s.transcript[lineIndex];
  const aims = aimsOf(m);
  const met = s.aimsMet || [];
  const declined = s.aimsDeclined || [];
  const next = nextAim(m, s);
  const then = (() => {
    const i = aims.findIndex((a, j) => a !== next && !met.includes(j) && !declined.includes(j));
    return i < 0 ? null : aims[i];
  })();
  const start = Math.max(0, lineIndex - 12);
  const transcript = s.transcript
    .slice(start, lineIndex)
    .map((l) => `${l.speaker}: ${l.text}`)
    .join('\n');
  const user = `MEETING: ${m.title}
WITH: ${m.who}

WHAT THE USER WANTS FROM THIS CALL (aims, in order):
${aims.map((a, i) => `${i + 1}. ${a}${met.includes(i) ? ' (achieved)' : declined.includes(i) ? ' (declined: never ask again)' : ''}`).join('\n') || '(none given)'}
NEXT AIM: ${next === null ? '(none open: keep the momentum, confirm the agreed next step)' : next}
THEN (if they refuse the next aim): ${then ?? '(none: confirm the agreed next step)'}

KNOWLEDGE BASE (the only facts you may use)

PITCH POINTS:
${m.points.map((p) => `${p.id}${p.must ? ' (must-say)' : ''}: ${p.text}`).join('\n') || '(none)'}

OBJECTIONS (trigger => the user's prepared counter; also facts you can use):
${m.objections.map((o) => `${o.id}: ${o.trigger} => ${o.response}`).join('\n') || '(none)'}

FAQ:
${m.faq.map((f) => `${f.id}: ${f.q} => ${f.a}`).join('\n') || '(none)'}

PRE-CALL NOTES:
${m.notes.map((n) => `${n.id}${usedNotes.has(n.id) ? ' (already suggested)' : ''}: ${n.text}`).join('\n') || '(none)'}
${shown ? `\nPLAYBOOK REPLY (${shown.source === 'objection' ? 'objection counter' : 'FAQ answer'}, already on screen): ${shown.text}\n` : ''}
EARLIER IN THE CALL (context only):
${transcript || '(nothing yet)'}

CLIENT JUST SAID (answer this):
${line.text}${retryNote ? `\n\n${retryNote}` : ''}`;

  const reply = await askClaudeJson<ClaudeSayReply>({
    model: config.liveModel,
    system: SAY_SYSTEM,
    user,
    maxTokens: 1024, // headroom; the reply itself is ~30 tokens
    timeoutMs: 10000,
    thinking: 'off', // a reply in ~1 s matters more than deep reasoning here
  });
  const pointIds = new Set(m.points.map((p) => p.id));
  for (const id of reply.covered_points || []) {
    if (pointIds.has(id) && !s.coveredPointIds.includes(id)) s.coveredPointIds.push(id);
  }
  const noteIds = new Set(m.notes.map((n) => n.id));
  for (const id of reply.notes_brought_up || []) {
    if (noteIds.has(id) && !s.surfacedNoteIds.includes(id)) s.surfacedNoteIds.push(id);
  }
  // Aims that look achieved (1-based in the prompt). Once met, an aim stays met.
  const metNow = new Set(s.aimsMet || []);
  for (const n of reply.aims_met || []) {
    const i = Number(n) - 1;
    if (Number.isInteger(i) && i >= 0 && i < aims.length && !metNow.has(i)) {
      metNow.add(i);
      log(`aim achieved: ${aims[i]}`);
    }
  }
  s.aimsMet = [...metNow].sort();
  const declinedNow = new Set(s.aimsDeclined || []);
  for (const n of reply.aims_declined || []) {
    const i = Number(n) - 1;
    if (Number.isInteger(i) && i >= 0 && i < aims.length && !metNow.has(i) && !declinedNow.has(i)) {
      declinedNow.add(i);
      log(`aim declined: ${aims[i]} | moving on to: ${nextAim(m, { aimsMet: s.aimsMet, aimsDeclined: [...declinedNow] }) ?? '(no aims left)'}`);
    }
  }
  s.aimsDeclined = [...declinedNow].sort();
  // Recompute after this line: if the client just refused the aim, nudge toward the next one.
  const nextNow = nextAim(m, s);
  let nudge = reply.nudge ?? '';
  if (asksForDeclined(nudge, aims, s.aimsDeclined)) {
    log(`nudge asked for a declined aim, replaced: "${nudge}"`);
    nudge = nextNow ? aimAsk(nextNow) : '';
  }
  const noteId = reply.note_id && noteIds.has(reply.note_id) && !usedNotes.has(reply.note_id) ? reply.note_id : undefined;
  return {
    say: composeSay(reply.answer ?? reply.say ?? '', nudge, nextNow ? aimAsk(nextNow) : ''),
    noteId,
    playbookAnswersIt: Boolean(shown && reply.playbook_answers_it === true),
    clientAsks: String(reply.client_asks || ''),
    angle: `gain "${reply.their_gain || ''}", proof "${reply.proof || ''}"`,
  };
}

// ---------- practice mode: Claude plays the client ----------

export function setPractice(s: Session, on: boolean, persona?: string) {
  const name = (persona ?? s.practice?.persona ?? DEFAULT_PERSONA).trim().slice(0, 120) || DEFAULT_PERSONA;
  s.practice = { on, persona: name };
  log(`practice ${on ? 'on' : 'off'}: ${name}`);
  save();
}

/**
 * The prep page reports when the client's voice starts and stops. Start: mute for the line's
 * expected length plus slack, so a missing "stopped" can't keep the mic off. Stop: 500 ms tail.
 */
export function botVoice(s: Session, speaking: boolean, voiceId = 'page') {
  const r = runtimes.get(s.id);
  if (!r) return;
  const line = [...s.transcript].reverse().find((l) => l.bot)?.text || '';
  if (speaking) r.gate.voiceStarted(Date.now(), voiceId, estimatedSpeechMs(line) + 1000);
  else r.gate.voiceFinished(Date.now(), voiceId, MUTE_TAIL_MS);
}

function practiceTick(s: Session) {
  const r = runtimes.get(s.id);
  const m = meetings.get(s.meetingId);
  if (!r || !m) return;
  const now = Date.now();
  const stage = practiceDue({
    on: Boolean(s.practice?.on),
    live: s.status === 'live',
    busy: r.practiceBusy,
    sttPending: r.sttPending,
    inSpeech: r.chunker.inSpeech,
    now,
    startedAt: s.startedAt,
    muteUntil: r.gate.mutedUntil,
    transcript: s.transcript,
    lastActivityAt: Math.max(r.lastVoicedAt, r.lastMeLineAt),
  });
  if (stage) void speakAsClient(s, m, r, stage);
}

async function speakAsClient(s: Session, m: Meeting, r: Runtime, stage: Stage) {
  r.practiceBusy = true;
  const before = s.transcript.length;
  let text = '';
  try {
    if (hasClaude()) {
      const out = await askClaudeJson<{ line?: string }>({
        model: config.followupModel,
        system: PRACTICE_SYSTEM,
        user: buildPracticePrompt(m, s.practice?.persona || DEFAULT_PERSONA, s.transcript, stage),
        maxTokens: 2000,
        timeoutMs: 20000,
        effort: 'low',
      });
      text = String(out.line || '').trim().replace(/^["']|["']$/g, '');
    }
  } catch (e) {
    log('practice client error', String(e));
  }
  if (!text) text = scriptedLine(m, s.transcript, stage);
  // The user started talking again while Claude was writing: let them finish first.
  const interrupted = s.transcript.length !== before || r.chunker.inSpeech;
  if (!interrupted && s.status === 'live' && s.practice?.on) {
    r.gate.newLine(Date.now(), estimatedSpeechMs(text)); // until the page reports in
    log(`practice client [${stage}]`);
    addLine(s, 'them', text, { bot: true });
  }
  r.practiceBusy = false;
}

/** The knowledge base and the aims: the only source of facts, dates and offers for SAY. */
function knowledgeText(m: Meeting): string {
  return [
    m.title, m.who, ...aimsOf(m),
    ...m.points.map((p) => p.text),
    ...m.objections.map((o) => o.response),
    ...m.faq.map((f) => `${f.q} ${f.a}`),
    ...m.notes.map((n) => n.text),
  ].join('\n');
}

/** What was said in the call (numbers the client or user said may be repeated back). */
function callText(s: Session): string {
  return s.transcript.map((l) => l.text).join('\n');
}

// ---------- compact view for the glasses ----------

export function glance(s: Session) {
  const m = meetings.get(s.meetingId);
  const elapsedMs = (s.endedAt || Date.now()) - s.startedAt;
  const lastClient = [...s.transcript].reverse().find(isClient);
  return {
    id: s.id,
    status: s.status,
    title: m?.title || '',
    elapsedSec: Math.floor(elapsedMs / 1000),
    them: lastClient?.text || null,
    say: s.reply?.text || null,
    followup: s.followup ? { summary: s.followup.summary, approved: s.followup.approved } : null,
    error: s.error || null,
  };
}
