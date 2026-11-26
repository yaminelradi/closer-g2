// Pure text layout for the lens. No DOM or SDK imports, so the server self-test can check it.

/** Chars per body line on the 576 px lens font. */
export const LENS_WIDTH = 54;
export const THEM_LINES = 2;
/** The server caps SAY at 12 words / 88 chars, which always fits 2 lines. */
export const SAY_LINES = 2;

/** Clip to n chars at a word boundary; only hard-cut if a single word is longer than the line. */
export function short(s: string, n: number): string {
  if (s.length <= n) return s;
  const cut = s.slice(0, n - 3);
  const space = cut.lastIndexOf(' ');
  const clipped = space > 0 ? cut.slice(0, space) : cut;
  return clipped.replace(/[\s,;:.\-–—]+$/, '') + '...';
}

/** Word-wrap into at most `maxLines` lines of `width` chars; the last line is clipped with "...". */
export function wrap(text: string, width: number, maxLines: number): string[] {
  const lines: string[] = [];
  let line = '';
  const words = text.trim().split(/\s+/);
  for (let i = 0; i < words.length; i++) {
    const next = line ? `${line} ${words[i]}` : words[i];
    if (next.length <= width) {
      line = next;
      continue;
    }
    if (lines.length === maxLines - 1) return [...lines, short(`${line} ${words.slice(i).join(' ')}`.trim(), width)];
    if (line) lines.push(line);
    line = words[i].length > width ? short(words[i], width) : words[i];
  }
  if (line) lines.push(line);
  return lines;
}

const fits = (text: string, lines: number) => !wrap(text, LENS_WIDTH, lines).some((l) => l.endsWith('...'));

/**
 * THEM lines. When the client said more than fits, show the END: the question or objection
 * they finished on is what the user has to answer ("THEM: ...What do you actually do?").
 */
export function themLines(them: string): string[] {
  const full = `THEM: ${them.trim()}`;
  if (fits(full, THEM_LINES)) return wrap(full, LENS_WIDTH, THEM_LINES);
  const sentences = them.trim().match(/[^.?!]+[.?!]+["')]*|[^.?!]+$/g)?.map((x) => x.trim()) ?? [them];
  let tail = '';
  for (let i = sentences.length - 1; i >= 0; i--) {
    const next = sentences.slice(i).join(' ');
    if (!fits(`THEM: ...${next}`, THEM_LINES)) break;
    tail = next;
  }
  if (!tail) {
    // Even the last sentence is too long: keep its last words.
    const words = sentences[sentences.length - 1].split(/\s+/);
    while (words.length > 1 && !fits(`THEM: ...${words.join(' ')}`, THEM_LINES)) words.shift();
    tail = words.join(' ');
  }
  return wrap(`THEM: ...${tail}`, LENS_WIDTH, THEM_LINES);
}

/** Live lens body: what the client just said, and what to say back. Nothing else. */
export function liveBodyText(them: string | null, say: string | null): string {
  if (!them) return '\n\nListening...';
  return [...themLines(them), '', ...wrap(`SAY: ${say ?? '...'}`, LENS_WIDTH, SAY_LINES)].join('\n');
}
