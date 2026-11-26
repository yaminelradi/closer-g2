// Picks what the user should say back to the client's latest line, without Claude.
// Priority: objection counter > FAQ answer > a pre-call note on the topic.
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

/**
 * Best playbook reply for one client line, or null if nothing fits.
 * `usedNoteIds`: notes already suggested this call, so the same note isn't pushed twice.
 */
export function matchReply(m: Meeting, text: string, usedNoteIds: ReadonlySet<string> = new Set()): ReplyHit | null {
  for (const o of m.objections) {
    if (triggerHit(o.trigger, text)) return { source: 'objection', text: clampWords(o.response), ref: o.id };
  }
  if (looksLikeQuestion(text)) {
    const best = m.faq
      .map((f) => ({ f, score: overlap(f.q, text) }))
      .sort((a, b) => b.score - a.score)[0];
    if (best && best.score >= 0.5) return { source: 'faq', text: clampWords(best.f.a), ref: best.f.id };
  }
  for (const n of m.notes) {
    if (!usedNoteIds.has(n.id) && strongHits(n.text, text).length >= 1) {
      return { source: 'note', text: clampWords(n.text), ref: n.id };
    }
  }
  return null;
}
