// Instant playbook replies, picked by keywords: objection counter > FAQ answer > pre-call note.
// Keyword note matching is too loose for real calls (a shared word like "first" isn't a shared
// topic), so with Claude on the engine passes notes: false and lets Claude decide on notes.
import { looksLikeQuestion, overlap, strongHits, triggerHit } from './match.js';
import type { Meeting, ReplySource } from './types.js';

export const MAX_SAY_WORDS = 16; // 2 lens lines (the 88-char cap is the real limit): an answer plus a short nudge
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

/**
 * SAY = the answer, then a nudge toward the next aim, together within the lens limit
 * (16 words, 88 chars). The answer stays whole: a cut answer ("$21K is total MRR across.")
 * is worse than a plainer nudge. If both don't fit, the nudge falls back to `shortNudge`
 * (the plain aim question), and only then is the answer trimmed at a sentence or clause.
 */
export function composeSay(answer: string, nudge: string, shortNudge = ''): string {
  const clean = (x: string) => x.trim().replace(/^["']|["']$/g, '').replace(/\s+/g, ' ');
  const asQuestion = (x: string) => (x && !/[?.!]$/.test(x) ? `${x}?` : x);
  const a0 = clean(answer);
  const a = a0 && !/[.!?]$/.test(a0) ? `${a0}.` : a0;
  const nudges = [asQuestion(clean(nudge)), asQuestion(clean(shortNudge))].filter(Boolean);
  if (!a) return nudges[0] ? fitSay(nudges[0]) : '';
  const fits = (x: string) => x.split(' ').length <= MAX_SAY_WORDS && x.length <= MAX_SAY_CHARS;
  for (const n of nudges) if (fits(`${a} ${n}`)) return `${a} ${n}`;
  if (!nudges.length) return fitSay(a);
  // Neither fits whole: keep the shortest nudge and cut the answer at the longest sentence or
  // clause that fits ("Makes sense, the IC and two partners need to sign off." -> "Makes sense."),
  // never mid-phrase.
  const n = nudges.reduce((x, y) => (y.length < x.length ? y : x));
  // Break only at punctuation followed by a space or the end, so "$1,200" and "$1.5M" stay whole.
  const pieces = a.match(/.+?[,;:.!?]+(?=\s|$)/g) ?? [a];
  let best = '';
  for (let i = 1; i <= pieces.length; i++) {
    const head = pieces.slice(0, i).join('').trim().replace(/[,;:]$/, '.');
    if (fits(`${head} ${n}`)) best = head;
  }
  if (best) return `${best} ${n}`;
  const short = fitSay(a, Math.max(3, MAX_SAY_WORDS - n.split(' ').length), Math.max(20, MAX_SAY_CHARS - n.length - 1));
  return `${/[.!?]$/.test(short) ? short : short + '.'} ${n}`;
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

// ---------- no promises ----------

const DAY = '(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|tonight|today|the weekend|eod|eow|end of (?:the )?(?:day|week|month|quarter)|this week|next week|this month|next month)';
const DATE_PATTERNS: RegExp[] = [
  new RegExp(`\\b(?:by|before|until|on|this|next|early|later|over)\\s+${DAY}\\b`, 'i'),
  /\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|tonight)\b/i,
  /\b(?:jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?\b/i,
  /\b(?:within|in)\s+(?:\d+|a|one|two|three|a few|a couple of)\s*(?:hours?|days?|weeks?|months?)\b/i,
  /\b(?:24|48|72)\s*(?:h|hrs?|hours?)\b/i,
];
const PROMISE_PATTERNS: RegExp[] = [
  /\b(?:i|we)(?:'ll|'d| will| would| can| could| shall| am going to| are going to)?\s+(?:send|share|email|forward|follow up|circle back|get back|get (?:you|that|it)|deliver|prepare|put together|draft|write up|loop you in|introduce|throw in|give you|offer|waive|refund|guarantee|promise|commit to|have (?:it|that|them) (?:to you|ready))\b/i,
  /\b(?:happy|glad|able) to (?:send|share|email|offer|give|throw in|waive|get you)\b/i,
  /\blet me (?:send|share|email|get back|follow up|circle back|check and)\b/i,
  /\b(?:i|we)(?:'ll| will)\s+(?:cover|confirm|come back|be in touch|reach out|provide|update you)\b/i,
  /\bwant me to (?:send|share|email|get|put)\b/i,
  /\b(?:discount|\d+\s*% off|free (?:trial|month|pilot|setup|onboarding|period)|money[- ]back|refund|guarantee[ds]?)\b/i,
];

export interface ReplySources {
  /** The knowledge base and the aims: the only source for offers and commitments. */
  knowledge: string;
  /** Plus the call so far: numbers and days the client named may be repeated back. */
  call: string;
}

const norm = (x: string) => x.toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, ' ');

/**
 * Why a reply must not be shown: it invents a number, commits the user to a date or
 * deadline, or promises a deliverable, discount or follow-up that isn't in the knowledge base.
 * Empty = safe to show.
 */
export function replyViolations(say: string, src: ReplySources): string[] {
  const text = norm(say);
  const kb = norm(src.knowledge);
  const said = `${kb}\n${norm(src.call)}`; // accepting "Tuesday" the client proposed is fine
  const out: string[] = [];
  const nums = unsupportedNumbers(say, `${src.knowledge}\n${src.call}`);
  if (nums.length) out.push(`number not in the knowledge base or call: ${nums.join(', ')}`);
  const all = (r: RegExp) => [...text.matchAll(new RegExp(r.source, 'gi'))].map((m) => m[0].trim());
  for (const r of DATE_PATTERNS) {
    for (const m of all(r)) if (!said.includes(m)) out.push(`commits to a date or deadline: "${m}"`);
  }
  for (const r of PROMISE_PATTERNS) {
    for (const m of all(r)) if (!kb.includes(m)) out.push(`makes a promise: "${m}"`);
  }
  return [...new Set(out)];
}
