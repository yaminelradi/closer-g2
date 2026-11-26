import { askClaudeJson } from './claude.js';
import { config, hasClaude, hasStt } from './config.js';
import { looksLikeQuestion, overlap, strongHits, triggerHit } from './match.js';
import { AudioChunker, transcribe } from './stt.js';
import { meetings, newId, save, sessions } from './store.js';
import type { Cue, CueType, Line, Meeting, Session, Speaker } from './types.js';
import { generateFollowUp } from './followup.js';

const PRIORITY: Record<CueType, number> = { objection: 4, answer: 4, note: 3, missed: 2, pace: 1 };
const CUE_TTL_MS = 30_000;
const MIN_CUE_HOLD_MS = 8_000;

interface Runtime {
  chunker: AudioChunker;
  sttChain: Promise<void>;
  analyzing: boolean;
  dirty: boolean;
  analyzedUpTo: number; // transcript index already sent to the cue engine
  lastMissedAt: number;
  lastPaceAt: number;
  lastNoteReminderAt: number;
}

const runtimes = new Map<string, Runtime>();

function rt(id: string): Runtime {
  let r = runtimes.get(id);
  if (!r) {
    r = {
      chunker: new AudioChunker(),
      sttChain: Promise.resolve(),
      analyzing: false,
      dirty: false,
      analyzedUpTo: 0,
      lastMissedAt: 0,
      lastPaceAt: 0,
      lastNoteReminderAt: 0,
    };
    runtimes.set(id, r);
  }
  return r;
}

const log = (...a: unknown[]) => console.log('[closer]', ...a);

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
    cueHistory: [],
    activeCue: null,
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
  s.activeCue = null;
  const r = rt(s.id);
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
  instantObjection(m, s, line);
  scheduleAnalysis(m, s);
  save();
}

export function flagMoment(s: Session) {
  const last = s.transcript.slice(-2).map((l) => l.text).join(' ');
  s.flags.push({ t: Date.now() - s.startedAt, text: last || '(flagged moment)' });
  save();
}

export function dismissCue(s: Session) {
  s.activeCue = null;
  save();
}

// ---------- cues ----------

function setCue(s: Session, type: CueType, text: string, ref?: string) {
  const now = Date.now();
  const recent = s.cueHistory.slice(-8);
  if (recent.some((c) => (ref && c.ref === ref && c.type === type) || c.text === text)) return;
  const a = s.activeCue;
  if (a && now - a.t < MIN_CUE_HOLD_MS && PRIORITY[type] < PRIORITY[a.type]) return;
  const cue: Cue = { id: newId('c'), type, text, ref, t: now };
  s.activeCue = cue;
  s.cueHistory.push(cue);
  log(`CUE [${type}] ${text}`);
}

function instantObjection(m: Meeting, s: Session, line: Line) {
  if (line.speaker === 'me') return;
  for (const o of m.objections) {
    if (triggerHit(o.trigger, line.text)) {
      setCue(s, 'objection', o.response, o.id);
      return;
    }
  }
}

function scheduleAnalysis(m: Meeting, s: Session) {
  const r = rt(s.id);
  if (r.analyzing) {
    r.dirty = true;
    return;
  }
  r.analyzing = true;
  const run = async () => {
    do {
      r.dirty = false;
      const from = r.analyzedUpTo;
      r.analyzedUpTo = s.transcript.length;
      try {
        if (hasClaude()) await analyzeWithClaude(m, s, from);
        else analyzeWithKeywords(m, s, from);
      } catch (e) {
        log('analysis error', String(e));
        analyzeWithKeywords(m, s, from); // never leave the user without cues
      }
    } while (r.dirty && s.status === 'live');
    r.analyzing = false;
    save();
  };
  void run();
}

function analyzeWithKeywords(m: Meeting, s: Session, from: number) {
  const fresh = s.transcript.slice(from);
  for (const line of fresh) {
    // points the user has covered
    if (line.speaker !== 'them') {
      const context = s.transcript.slice(-3).map((l) => l.text).join(' ');
      for (const p of m.points) {
        if (!s.coveredPointIds.includes(p.id) && overlap(p.text, context) >= 0.4) s.coveredPointIds.push(p.id);
      }
    }
    if (line.speaker === 'me') continue;
    // their questions
    if (looksLikeQuestion(line.text)) {
      const best = m.faq
        .map((f) => ({ f, score: overlap(f.q, line.text) }))
        .sort((a, b) => b.score - a.score)[0];
      if (best && best.score >= 0.5) {
        setCue(s, 'answer', best.f.a, best.f.id);
        continue;
      }
    }
    // notes whose topic just came up
    for (const n of m.notes) {
      if (s.surfacedNoteIds.includes(n.id)) continue;
      if (strongHits(n.text, line.text).length >= 1) {
        s.surfacedNoteIds.push(n.id);
        setCue(s, 'note', n.text, n.id);
        break;
      }
    }
  }
}

interface ClaudeCueReply {
  covered_points?: string[];
  surfaced_notes?: string[];
  cue?: { type: 'objection' | 'answer' | 'note'; text: string; ref?: string | null } | null;
}

const CUE_SYSTEM = `You are Closer, a live wingman for sales calls and pitches. Your output appears on smart glasses with a tiny monochrome screen, read in a one-second glance while the user keeps talking.

You get the meeting playbook, the call state and the latest transcript. "me" is the user, "them" is the other side, "?" means the speaker is unknown (judge from content).

Return ONLY a JSON object:
{"covered_points": [ids], "surfaced_notes": [ids], "cue": null or {"type": "objection"|"answer"|"note", "ref": id or null, "text": "..."}}

Rules:
- covered_points: ids of pitch points the user has clearly made anywhere in the transcript so far.
- cue: only if it helps the user RIGHT NOW, based on the lines marked NEW. Otherwise null. Priority: an objection they just raised, then a question they just asked, then a pre-call note whose topic just came up.
- objection: give the playbook response, shortened if needed. If no playbook response fits, give a short, honest counter.
- answer: answer their question from the playbook and meeting info only. If the answer is not there, text = "Say you'll follow up on <topic>".
- note: the note itself, shortened. Only when the conversation is clearly on that topic. Add its id to surfaced_notes.
- text: 12 words max, plain words, no emojis, no quotes, no lead-in like "Cue:".
- Never repeat a cue listed under recent cues.`;

async function analyzeWithClaude(m: Meeting, s: Session, from: number) {
  const recentStart = Math.max(0, s.transcript.length - 14);
  const transcript = s.transcript
    .slice(recentStart)
    .map((l, i) => `${recentStart + i >= from ? 'NEW ' : ''}${l.speaker}: ${l.text}`)
    .join('\n');
  const user = `MEETING: ${m.title}
WITH: ${m.who}
GOAL: ${m.goal}

PITCH POINTS:
${m.points.map((p) => `${p.id}${p.must ? ' (must-say)' : ''}: ${p.text}`).join('\n') || '(none)'}

OBJECTIONS (trigger => response):
${m.objections.map((o) => `${o.id}: ${o.trigger} => ${o.response}`).join('\n') || '(none)'}

FAQ:
${m.faq.map((f) => `${f.id}: ${f.q} => ${f.a}`).join('\n') || '(none)'}

PRE-CALL NOTES:
${m.notes.map((n) => `${n.id}: ${n.text}`).join('\n') || '(none)'}

STATE: covered points [${s.coveredPointIds.join(', ')}], notes already shown [${s.surfacedNoteIds.join(', ')}]
RECENT CUES: ${s.cueHistory.slice(-6).map((c) => c.text).join(' | ') || '(none)'}

TRANSCRIPT:
${transcript}`;

  const reply = await askClaudeJson<ClaudeCueReply>({
    model: config.liveModel,
    system: CUE_SYSTEM,
    user,
    maxTokens: 250,
    timeoutMs: 12000,
  });
  const pointIds = new Set(m.points.map((p) => p.id));
  for (const id of reply.covered_points || []) {
    if (pointIds.has(id) && !s.coveredPointIds.includes(id)) s.coveredPointIds.push(id);
  }
  const noteIds = new Set(m.notes.map((n) => n.id));
  for (const id of reply.surfaced_notes || []) {
    if (noteIds.has(id) && !s.surfacedNoteIds.includes(id)) s.surfacedNoteIds.push(id);
  }
  const c = reply.cue;
  if (c && c.text && ['objection', 'answer', 'note'].includes(c.type)) {
    if (c.type === 'note' && c.ref && noteIds.has(c.ref) && !s.surfacedNoteIds.includes(c.ref)) {
      s.surfacedNoteIds.push(c.ref);
    }
    setCue(s, c.type, c.text.slice(0, 90), c.ref || undefined);
  }
}

// ---------- timers: expiry, missed points, leftover notes, pace ----------

export function tick() {
  const s = sessions.live();
  if (!s || s.status !== 'live') return;
  const m = meetings.get(s.meetingId);
  if (!m) return;
  const now = Date.now();
  const r = rt(s.id);
  if (s.activeCue && now - s.activeCue.t > CUE_TTL_MS) s.activeCue = null;

  const elapsed = now - s.startedAt;
  const duration = Math.max(1, m.durationMin) * 60_000;

  // Must-say points still missing past 60% of the call
  if (elapsed > duration * 0.6 && now - r.lastMissedAt > 45_000) {
    const missing = m.points.find(
      (p) => p.must && !s.coveredPointIds.includes(p.id) && !s.cueHistory.some((c) => c.ref === p.id),
    );
    if (missing && !s.activeCue) {
      setCue(s, 'missed', `Don't forget: ${missing.text}`, missing.id);
      r.lastMissedAt = now;
    }
  }

  // Notes never brought up, past 80% of the call
  if (elapsed > duration * 0.8 && now - r.lastNoteReminderAt > 40_000 && !s.activeCue) {
    const left = m.notes.filter((n) => !s.surfacedNoteIds.includes(n.id));
    if (left.length) {
      s.surfacedNoteIds.push(left[0].id);
      setCue(s, 'note', `${left.length} note${left.length > 1 ? 's' : ''} left: ${left[0].text}`, left[0].id);
      r.lastNoteReminderAt = now;
    }
  }

  // Talking too much
  const { me, them } = s.talkMs;
  if (me + them > 90_000 && me / (me + them) > 0.75 && now - r.lastPaceAt > 120_000 && !s.activeCue) {
    setCue(s, 'pace', "You're doing most of the talking. Ask a question.");
    r.lastPaceAt = now;
  }
}

// ---------- compact view for the glasses ----------

export function glance(s: Session) {
  const m = meetings.get(s.meetingId);
  const points = m?.points || [];
  const next = points.find((p) => !s.coveredPointIds.includes(p.id));
  const { me, them } = s.talkMs;
  const elapsedMs = (s.endedAt || Date.now()) - s.startedAt;
  return {
    id: s.id,
    status: s.status,
    title: m?.title || '',
    elapsedSec: Math.floor(elapsedMs / 1000),
    durationSec: (m?.durationMin || 0) * 60,
    pointsDone: s.coveredPointIds.length,
    pointsTotal: points.length,
    nextPoint: next?.text || null,
    cue: s.activeCue ? { id: s.activeCue.id, type: s.activeCue.type, text: s.activeCue.text } : null,
    notesLeft: (m?.notes.length || 0) - s.surfacedNoteIds.length,
    talkMePct: me + them > 20_000 ? Math.round((me / (me + them)) * 100) : null,
    lastHeard: s.transcript.at(-1)?.text || null,
    flags: s.flags.length,
    followup: s.followup
      ? { summary: s.followup.summary, nextSteps: s.followup.nextSteps, approved: s.followup.approved }
      : null,
    error: s.error || null,
  };
}
