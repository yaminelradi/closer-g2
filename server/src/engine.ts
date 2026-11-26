import { askClaudeJson } from './claude.js';
import { config, hasClaude, hasStt } from './config.js';
import { overlap, strongHits } from './match.js';
import { decideReply, FALLBACK_SAY, fitSay, matchReply, MAX_SAY_WORDS, type ReplyHit } from './reply.js';
import { AudioChunker, transcribe, type MicLog, type Utterance } from './stt.js';
import { meetings, newId, save, sessions } from './store.js';
import type { Line, Meeting, ReplySource, Session, Speaker } from './types.js';
import { generateFollowUp } from './followup.js';

// The live lens shows two things: what the client just said (THEM) and one
// suggested reply (SAY). Everything else (points, notes, objections, talk time)
// is tracked quietly here and only shown in the after-call report.

interface Runtime {
  chunker: AudioChunker;
  sttChain: Promise<void>;
  replySeq: number; // bumps on every client line; stale Claude replies are dropped
}

const runtimes = new Map<string, Runtime>();

/** Mic debug output. Drops always print; per-second levels only with MIC_DEBUG=1. */
const micLog: MicLog = (kind, msg) => {
  if (kind === 'drop' || config.micDebug) console.log(`[mic] ${kind === 'drop' ? 'DROP ' : ''}${msg}`);
};

function rt(id: string): Runtime {
  let r = runtimes.get(id);
  if (!r) {
    r = { chunker: new AudioChunker(config.micUnknownAs, micLog), sttChain: Promise.resolve(), replySeq: 0 };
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
  rt(s.id);
  log('session started', s.id, meeting.title);
  return s;
}

export async function endSession(s: Session) {
  if (s.status !== 'live') return;
  s.status = 'ending';
  const r = rt(s.id);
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
  const ready = r.chunker.push(bytes, role);
  s.talkMs = { ...r.chunker.talkMs };
  if (!hasStt()) return;
  for (const u of ready) enqueueTranscription(s, u);
}

function enqueueTranscription(s: Session, u: Utterance) {
  const r = rt(s.id);
  r.sttChain = r.sttChain.then(async () => {
    try {
      const text = await transcribe(u.pcm, u.voicedMs, micLog);
      if (text) addLine(s, u.speaker, text);
    } catch (e) {
      micLog('drop', `dropped ${Math.round(u.pcm.length / 16)} ms chunk: speech-to-text failed: ${String(e).slice(0, 200)}`);
      s.error = String(e);
    }
  });
}

export function addLine(s: Session, speaker: Speaker, text: string) {
  if (s.status !== 'live' && s.status !== 'ending') return;
  const line: Line = { t: Date.now() - s.startedAt, speaker, text: text.trim() };
  if (!line.text) return;
  s.transcript.push(line);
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
      const out = await claudeReply(m, s, lineIndex, hit, usedNotes);
      if (seq !== r.replySeq || s.status !== 'live') return; // client spoke again or call ended
      log(`claude: client asks "${out.clientAsks}" | playbook answers it: ${out.playbookAnswersIt}`);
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
  client_asks?: string;
  playbook_answers_it?: boolean;
  say?: string;
  note_id?: string | null;
  covered_points?: string[];
  notes_brought_up?: string[];
}

const SAY_SYSTEM = `You are Closer, a live wingman for sales calls and pitches. The user wears smart glasses with a tiny screen. When the client says something, you give the user ONE short line to say back, read in a one-second glance.

"me" is the user, "them" is the client, "?" is unknown (usually the client).

Return ONLY a JSON object:
{"client_asks": "...", "playbook_answers_it": true|false, "say": "...", "note_id": id or null, "covered_points": [ids], "notes_brought_up": [ids]}

client_asks: in under 10 words, what the client actually wants to know or is pushing back on in CLIENT JUST SAID. If they ask a question, it's that question (e.g. "is the market big enough").

playbook_answers_it: only when a PLAYBOOK REPLY is shown. true only if that reply directly answers client_asks. A reply about a different concern in the same line is false: for "nobody wears glasses, isn't the market tiny?" the question is market size, so a counter about glasses is false. No PLAYBOOK REPLY: false.

Rules for "say" (always write one, even when playbook_answers_it is true):
- Answer ONLY the line under CLIENT JUST SAID. Earlier lines are context; never answer an earlier question again.
- A natural reply in the user's voice that moves toward the meeting goal.
- Only state facts found in the pitch points, objection counters, FAQ or meeting info. Don't invent numbers, features, technical details or promises.
- Answer client_asks directly, with the most relevant fact from the pitch points, FAQ or objection counters. If playbook_answers_it is false, do NOT restate or reword the playbook reply: it was rejected because it misses the question. E.g. for "isn't the market tiny?" answer with a market fact, not a hardware point.
- Pre-call notes: use one only if it truly fits what the client is talking about right now. A shared word is not enough (e.g. "first ten customers" has nothing to do with "privacy-first tools"). If you use one, work it in naturally and set note_id to its id. Otherwise note_id is null. Never use a note marked (already suggested).
- If they asked something the playbook can't answer: "Good question, I'll follow up on <topic>".
- ONE short sentence, ${MAX_SAY_WORDS} words max. Count the words; never write a second sentence. Plain words, no emojis, no quotes, no lead-in like "Say:".

covered_points: ids of pitch points the user ("me") has clearly made anywhere in the transcript.
notes_brought_up: ids of pre-call notes the user ("me") has clearly brought up.`;

async function claudeReply(
  m: Meeting,
  s: Session,
  lineIndex: number,
  shown: ReplyHit | null,
  usedNotes: ReadonlySet<string>,
): Promise<{ say: string; noteId?: string; playbookAnswersIt: boolean; clientAsks: string }> {
  const line = s.transcript[lineIndex];
  const start = Math.max(0, lineIndex - 12);
  const transcript = s.transcript
    .slice(start, lineIndex)
    .map((l) => `${l.speaker}: ${l.text}`)
    .join('\n');
  const user = `MEETING: ${m.title}
WITH: ${m.who}
GOAL: ${m.goal}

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
${line.text}`;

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
  const noteId = reply.note_id && noteIds.has(reply.note_id) && !usedNotes.has(reply.note_id) ? reply.note_id : undefined;
  return {
    say: fitSay(String(reply.say || '').replace(/^["']|["']$/g, '')),
    noteId,
    playbookAnswersIt: Boolean(shown && reply.playbook_answers_it === true),
    clientAsks: String(reply.client_asks || ''),
  };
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
