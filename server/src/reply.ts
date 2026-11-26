// Instant playbook replies, picked by keywords: objection counter > FAQ answer > pre-call note.
// Keyword note matching is too loose for real calls (a shared word like "first" isn't a shared
// topic), so with Claude on the engine passes notes: false and lets Claude decide on notes.
import { looksLikeQuestion, overlap, strongHits, triggerHit } from './match.js';
import type { Meeting, ReplySource } from './types.js';

export const MAX_SAY_WORDS = 12;
export const FALLBACK_SAY = 'Keep going';

export interface ReplyHit {
  source: Exclude<ReplySource, 'claude' | 'fallback'>;
  text: string;
  ref: string;
}

/** Cut to at most `n` words and drop dangling punctuation. */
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
