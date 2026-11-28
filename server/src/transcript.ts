// Transcript helpers that need no I/O, so the self-test can check them.
import type { Line, Meeting } from './types.js';
import { overlap, words } from './match.js';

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

export const ECHO_MIN_WORDS = 3;
export const ECHO_SHARE = 0.7;

/**
 * The client's voice from the speakers, picked up by the mic and transcribed as "me"
 * (seen live: "me: of that growth is new logos versus existing customers expanding?").
 * A "me" chunk is an echo when most of its words come from the client's last 2 lines.
 */
export function echoOfClient(text: string, transcript: Line[]): string | null {
  const client = transcript.filter((l) => l.speaker !== 'me').slice(-2).map((l) => l.text).join(' ');
  if (!client) return null;
  const kw = new Set(words(text));
  if (kw.size < ECHO_MIN_WORDS) {
    // Short fragment: the END of the client's voice arriving just after the mute ends (seen:
    // "was measured.", "Need from us to move?"). Echo only if it is the first thing after the
    // client's line, has at most 5 words, and every content word is in that line's last 5 words.
    // ("New logos." answering "new logos versus expansion?" is mid-line, so it stays.)
    const last = transcript[transcript.length - 1];
    const n = text.split(/\s+/).filter((w) => /[a-z0-9]/i.test(w)).length;
    const tail = last ? last.text.split(/\s+/).slice(-5).join(' ') : '';
    if (last && last.speaker !== 'me' && n <= 5 && kw.size > 0 && overlap(text, tail) === 1) {
      return `short fragment of the client's last line (speaker echo)`;
    }
    return null;
  }
  const share = overlap(text, client);
  return share >= ECHO_SHARE ? `${Math.round(share * 100)}% of its words are the client's last lines (speaker echo)` : null;
}
