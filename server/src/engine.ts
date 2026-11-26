import { askClaudeJson } from './claude.js';
import { config, hasClaude, hasStt } from './config.js';
import { overlap, strongHits } from './match.js';
import { clampWords, FALLBACK_SAY, matchReply, MAX_SAY_WORDS, type ReplyHit } from './reply.js';
import { AudioChunker, transcribe } from './stt.js';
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

function rt(id: string): Runtime {
  let r = runtimes.get(id);
  if (!r) {
    r = { chunker: new AudioChunker(), sttChain: Promise.resolve(), replySeq: 0 };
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
  const tail = r.chunker.flush();
  if (tail && hasStt()) enqueueTranscription(s, tail.pcm, tail.speaker);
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
  if (s.status !== 'live') return;
  const r = rt(s.id);
  const ready = r.chunker.push(bytes, role);
  s.talkMs = { ...r.chunker.talkMs };
  if (!hasStt()) return;
  for (const u of ready) enqueueTranscription(s, u.pcm, u.speaker);
}

function enqueueTranscription(s: Session, pcm: Int16Array, speaker: Speaker) {
  const r = rt(s.id);
  r.sttChain = r.sttChain.then(async () => {
    try {
      const text = await transcribe(pcm);
      if (text) addLine(s, speaker, text);
    } catch (e) {
      log('stt error', String(e));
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
  const reply = { id: newId('r'), source, text: clampWords(text), ref, lineIndex, t: Date.now() };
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
  const hit = matchReply(m, line.text, usedNotes);

  // Objection counters and FAQ answers are the user's own words: show them as written, instantly.
  if (hit && hit.source !== 'note') return setReply(s, lineIndex, hit.source, hit.text, hit.ref);

  if (!hasClaude()) {
    if (hit) return setReply(s, lineIndex, hit.source, hit.text, hit.ref);
    return setReply(s, lineIndex, 'fallback', FALLBACK_SAY);
  }

  // Claude writes a natural reply. A matching note shows right away and Claude works it in.
  if (hit) setReply(s, lineIndex, hit.source, hit.text, hit.ref);
  else s.reply = null; // lens shows "SAY: ..." while Claude writes
  void (async () => {
    try {
      const text = await claudeReply(m, s, lineIndex, hit);
      if (seq !== r.replySeq || s.status !== 'live') return; // client spoke again or call ended
      setReply(s, lineIndex, hit ? 'note' : 'claude', text || hit?.text || FALLBACK_SAY, hit?.ref);
    } catch (e) {
      log('reply error', String(e));
      if (seq === r.replySeq && !s.reply) setReply(s, lineIndex, 'fallback', FALLBACK_SAY);
    }
    save();
  })();
}

interface ClaudeSayReply {
  say?: string;
  covered_points?: string[];
  notes_brought_up?: string[];
}

const SAY_SYSTEM = `You are Closer, a live wingman for sales calls and pitches. The user wears smart glasses with a tiny screen. When the client says something, you give the user ONE short line to say back, read in a one-second glance.

"me" is the user, "them" is the client, "?" is unknown (usually the client).

Return ONLY a JSON object:
{"say": "...", "covered_points": [ids], "notes_brought_up": [ids]}

Rules for "say":
- A natural reply to the client's LATEST line, in the user's voice, that moves toward the meeting goal.
- Use the pitch points and meeting info. Don't invent numbers, features or promises.
- If a NOTE TO WORK IN is given, work it into the reply naturally.
- If they asked something the playbook can't answer: "Good question, I'll follow up on <topic>".
- ${MAX_SAY_WORDS} words max. Plain words, no emojis, no quotes, no lead-in like "Say:".

covered_points: ids of pitch points the user ("me") has clearly made anywhere in the transcript.
notes_brought_up: ids of pre-call notes the user ("me") has clearly brought up.`;

async function claudeReply(m: Meeting, s: Session, lineIndex: number, note: ReplyHit | null): Promise<string> {
  const start = Math.max(0, lineIndex - 13);
  const transcript = s.transcript
    .slice(start, lineIndex + 1)
    .map((l) => `${l.speaker}: ${l.text}`)
    .join('\n');
  const user = `MEETING: ${m.title}
WITH: ${m.who}
GOAL: ${m.goal}

PITCH POINTS:
${m.points.map((p) => `${p.id}${p.must ? ' (must-say)' : ''}: ${p.text}`).join('\n') || '(none)'}

FAQ:
${m.faq.map((f) => `${f.id}: ${f.q} => ${f.a}`).join('\n') || '(none)'}

PRE-CALL NOTES:
${m.notes.map((n) => `${n.id}: ${n.text}`).join('\n') || '(none)'}
${note ? `\nNOTE TO WORK IN: ${note.text}\n` : ''}
TRANSCRIPT (last line is the one to answer):
${transcript}`;

  const reply = await askClaudeJson<ClaudeSayReply>({
    model: config.liveModel,
    system: SAY_SYSTEM,
    user,
    maxTokens: 200,
    timeoutMs: 10000,
  });
  const pointIds = new Set(m.points.map((p) => p.id));
  for (const id of reply.covered_points || []) {
    if (pointIds.has(id) && !s.coveredPointIds.includes(id)) s.coveredPointIds.push(id);
  }
  const noteIds = new Set(m.notes.map((n) => n.id));
  for (const id of reply.notes_brought_up || []) {
    if (noteIds.has(id) && !s.surfacedNoteIds.includes(id)) s.surfacedNoteIds.push(id);
  }
  return clampWords(String(reply.say || '').replace(/^["']|["']$/g, ''));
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
