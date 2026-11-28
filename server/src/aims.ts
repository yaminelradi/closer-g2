// What the user wants from the call ("aims", up to 3) and how SAY asks for them.
import type { Meeting, Session } from './types.js';
import { overlap } from './match.js';

export const MAX_AIMS = 3;

/** The meeting's aims, in order. Meetings saved before aims existed have just a goal. */
export function aimsOf(m: Pick<Meeting, 'goal'> & Partial<Pick<Meeting, 'aims'>>): string[] {
  const list = Array.isArray(m.aims) && m.aims.length ? m.aims : m.goal ? [m.goal] : [];
  return list.map((a) => a.trim()).filter(Boolean).slice(0, MAX_AIMS);
}

/**
 * Index of the first aim that is neither achieved nor declined, or -1 when none is left.
 * A declined aim is skipped: after "too early for a ticket", SAY moves on to the next aim.
 */
export function nextAimIndex(aims: string[], met: number[] = [], declined: number[] = []): number {
  return aims.findIndex((_, i) => !met.includes(i) && !declined.includes(i));
}

export function nextAim(m: Meeting, s: Pick<Session, 'aimsMet' | 'aimsDeclined'>): string | null {
  const aims = aimsOf(m);
  const i = nextAimIndex(aims, s.aimsMet, s.aimsDeclined);
  return i < 0 ? null : aims[i];
}

/** The nudge asks for an aim the client already declined ("Would you commit to a $250K ticket?"). */
export function asksForDeclined(nudge: string, aims: string[], declined: number[] = []): boolean {
  return !!nudge && declined.some((i) => aims[i] && overlap(aims[i], nudge) >= 0.6);
}

/** Aims are written about the client ("their", "them"); SAY talks to them ("your", "you"). */
function toYou(text: string): string {
  return text
    .replace(/\btheir\b/gi, 'your')
    .replace(/\bthem\b/gi, 'you')
    .replace(/\bthey(?:'re| are)\b/gi, "you're")
    .replace(/\bthey\b/gi, 'you');
}

const lowerFirst = (x: string) => (x ? x[0].toLowerCase() + x.slice(1) : x);

/**
 * Turn an aim into the line that asks for it:
 *   "Book a partner meeting next week"       -> "Can we book a partner meeting next week?"
 *   "Get them to commit to a $250K ticket"   -> "Would you commit to a $250K ticket?"
 *   "Learn their decision process"           -> "Can you walk me through your decision process?"
 */
export function aimAsk(aim: string): string {
  const a = aim.trim().replace(/[.!?]+$/, '');
  if (!a) return 'What would a good next step look like for you?';
  if (/^(can|could|would|will|shall|do|does|is|are|what|how|who|when|where)\b/i.test(a)) return `${toYou(a)}?`;
  let m = a.match(/^get (?:them|the client|the investor|him|her|the team) to (.+)$/i);
  if (m) return `Would you ${toYou(m[1])}?`;
  m = a.match(/^(?:learn|understand|find out|discover|map|uncover)(?: about)? (.+)$/i);
  if (m) return `Can you walk me through ${toYou(m[1])}?`;
  return `Can we ${lowerFirst(toYou(a))}?`;
}
