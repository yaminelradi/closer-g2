// Transcript helpers that need no I/O, so the self-test can check them.
import type { Line, Meeting } from './types.js';

export const STT_CONTEXT_CHARS = 200;
export const MERGE_GAP_MS = 1500;

/** The meeting part of the Whisper prompt: what it parrots back over noise ("Pitch..."). */
export function sttHeader(m: Pick<Meeting, 'title' | 'who'>): string {
  return `Meeting: ${m.title}${m.who ? `, with ${m.who}` : ''}.`;
}

/**
 * Whisper's "prompt": the meeting plus the tail of the conversation, so names, product
 * words and the topic carry over from chunk to chunk. Only the last ~200 chars of talk.
 */
export function buildSttPrompt(m: Pick<Meeting, 'title' | 'who'>, transcript: Line[]): string {
  const head = sttHeader(m);
  const talk = transcript.map((l) => l.text).join(' ');
  let tail = talk.slice(-STT_CONTEXT_CHARS);
  if (tail.length < talk.length) tail = tail.slice(tail.indexOf(' ') + 1); // start on a whole word
  return tail ? `${head} ${tail}` : head;
}

/** Audio timing of the last "me" line, to decide whether the next chunk continues it. */
export interface MeChunk {
  lineIndex: number;
  endMs: number;
}

/**
 * A pause can split one sentence into two Whisper chunks. Join the new "me" chunk onto the
 * previous "me" line when it is still the last line, started within 1.5 s of it ending,
 * and the previous text didn't end a sentence.
 */
export function shouldMerge(transcript: Line[], prev: MeChunk | null, next: { speaker: string; startMs: number }): boolean {
  if (!prev || next.speaker !== 'me') return false;
  if (prev.lineIndex !== transcript.length - 1) return false; // someone spoke in between
  const line = transcript[prev.lineIndex];
  if (line.speaker !== 'me' || line.bot) return false;
  if (next.startMs - prev.endMs > MERGE_GAP_MS) return false;
  return !/[.?!]["')\]]*$/.test(line.text.trim());
}

export function mergeText(a: string, b: string): string {
  const left = a.trim().replace(/[,;:\-–—]+$/, '');
  const right = b.trim();
  // Whisper capitalizes each chunk; a continuation shouldn't start a new sentence.
  const cont = /^[A-Z][a-z]/.test(right) && !/^I\b/.test(right) ? right[0].toLowerCase() + right.slice(1) : right;
  return `${left} ${cont}`;
}
