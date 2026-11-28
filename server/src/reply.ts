// Instant playbook replies, picked by keywords: objection counter > FAQ answer > pre-call note.
// Keyword note matching is too loose for real calls (a shared word like "first" isn't a shared
// topic), so with Claude on the engine passes notes: false and lets Claude decide on notes.
import { looksLikeQuestion, overlap, strongHits, triggerHit } from './match.js';
import type { Meeting, ReplySource } from './types.js';

export const MAX_SAY_WORDS = 14; // ~2 lens lines, room for a fact plus a short nudge
/** "SAY: " + this many chars fits on 2 lens lines of ~54 chars after word wrap. */
export const MAX_SAY_CHARS = 88;
export const FALLBACK_SAY = 'Keep going';

// Words a reply should never end on ("...what to", "...and the").
const DANGLING = new Set(
  'a an the to of and or but so for with in on at by from as that what which who your our my their its is are was be if than then'.split(' '),
);

/**
 * Fit a reply on the lens: max 14 words and 88 chars, never cut mid-thought.
 * Over the limit, it keeps the longest complete sentence that fits, else ends at a
 * clause break, else at a word boundary, and drops dangling words like "to" or "the".
 */
export function fitSay(text: string, maxWords = MAX_SAY_WORDS, maxChars = MAX_SAY_CHARS): string {
  const all = text.trim().replace(/\s+/g, ' ').split(' ').filter(Boolean);
  if (all.length <= maxWords && all.join(' ').length <= maxChars) return all.join(' ');
  const words: string[] = [];
  for (const w of all) {
    if (words.length >= maxWords || [...words, w].join(' ').length > maxChars) break;
    words.push(w);
  }
  const endAt = (re: RegExp) => {
    for (let i = words.length - 1; i >= 3; i--) if (re.test(words[i])) return i + 1;
    return 0;
  };
  let cut = endAt(/[.!?]["')]*$/); // a whole sentence
  if (!cut) cut = endAt(/[,;:]$/); // a clause
  let out = words.slice(0, cut || words.length);
  while (out.length > 3 && DANGLING.has(out[out.length - 1].toLowerCase().replace(/[^a-z']/g, ''))) out.pop();
  return out.join(' ').replace(/[\s,;:\-–—]+$/, '');
}

export interface ReplyHit {
  source: Exclude<ReplySource, 'claude' | 'fallback'>;
  text: string;
  ref: string;
}

/** Cut to at most `n` words and drop dangling punctuation. Prefer fitSay for lens text. */
export function clampWords(text: string, n = MAX_SAY_WORDS): string {
  const w = text.trim().split(/\s+/).filter(Boolean);
  if (w.length <= n) return w.join(' ');
  return w.slice(0, n).join(' ').replace(/[\s,;:\-–—]+$/, '');
}

export interface MatchOptions {
  /** Also match pre-call notes by keyword. Demo mode only. Default true. */
  notes?: boolean;
  /** Notes already suggested this call, so the same note isn't pushed twice. */
  usedNoteIds?: ReadonlySet<string>;
}

/** Best playbook reply for one client line, or null if nothing fits. */
export function matchReply(m: Meeting, text: string, opts: MatchOptions = {}): ReplyHit | null {
  const { notes = true, usedNoteIds = new Set<string>() } = opts;
  for (const o of m.objections) {
    if (triggerHit(o.trigger, text)) return { source: 'objection', text: clampWords(o.response), ref: o.id };
  }
  if (looksLikeQuestion(text)) {
    const best = m.faq
      .map((f) => ({ f, score: overlap(f.q, text) }))
      .sort((a, b) => b.score - a.score)[0];
    if (best && best.score >= 0.5) return { source: 'faq', text: clampWords(best.f.a), ref: best.f.id };
  }
  if (!notes) return null;
  for (const n of m.notes) {
    if (!usedNoteIds.has(n.id) && strongHits(n.text, text).length >= 1) {
      return { source: 'note', text: clampWords(n.text), ref: n.id };
    }
  }
  return null;
}

/** What Claude said about the client's line (see SAY_SYSTEM in engine.ts). */
export interface ClaudeVerdict {
  /** Does the instant playbook reply directly answer what the client just asked? */
  playbookAnswersIt: boolean;
  say: string;
}

/**
 * The instant playbook reply is a placeholder so the lens is never empty. Claude's reply is
 * the closer version (answers their question, proves it, nudges toward the goal), so it
 * replaces the instant one whenever Claude wrote one. Fall back only if nothing is on screen.
 */
export function decideReply(shown: ReplyHit | null, v: ClaudeVerdict): 'keep' | 'replace' | 'fallback' {
  if (v.say) return 'replace';
  return shown ? 'keep' : 'fallback';
}

// ---------- wrap-ups: always push for the meeting goal ----------

const WRAP_UP = [
  /\bnext steps?\b/i,
  /\bwhat('s| is| are)? (the )?next\b/i,
  /\bwhere do we go from here\b/i,
  /\bhow (do|should|shall) we (proceed|move forward|continue)\b/i,
  /\bwhat (do|would) you (need|want) from (me|us)\b/i,
  /\bwhat('s| is) (the|your) ask\b/i,
  /\b(we're|we are|i'm|i am) (out of|running out of|short on) time\b/i,
  /\b(let's|let us) (wrap|stay in touch|keep in touch)\b/i,
  /\bwrap (this|it|things) up\b/i,
  /\bhow can (i|we) help\b/i,
];

/** The client is asking about next steps or closing the meeting. */
export function isWrapUp(text: string): boolean {
  return WRAP_UP.some((r) => r.test(text));
}

/** Turn the meeting goal into the ask: "Get a follow-up call this week" -> "Can we get a follow-up call this week?" */
export function goalAsk(goal: string): string {
  const g = goal.trim().replace(/[.!?]+$/, '');
  if (!g) return 'What would a good next step look like for you?';
  if (/^(can|could|would|will|shall) /i.test(g)) return `${g}?`;
  return fitSay(`Can we ${g[0].toLowerCase()}${g.slice(1)}?`);
}

// ---------- no invented facts ----------

/**
 * Numbers in a reply that appear nowhere in the playbook or the conversation.
 * A reply with one is made up ("$2M seed", "40 customers") and must not be shown.
 */
export function unsupportedNumbers(say: string, sources: string): string[] {
  const norm = (x: string) => x.replace(/[$,]/g, '').toLowerCase();
  const known = new Set((sources.match(/\$?\d[\d,.]*\s*(?:[kmb]\b|%)?/gi) || []).map(norm));
  const known2 = norm(sources);
  return (say.match(/\$?\d[\d,.]*\s*(?:[kmb]\b|%)?/gi) || [])
    .map((n) => n.trim().replace(/[.,]$/, ''))
    .filter((n) => !known.has(norm(n)) && !known2.includes(norm(n)));
}
