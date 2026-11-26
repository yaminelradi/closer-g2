// Small keyword helpers. Used for instant objection cues (before Claude replies)
// and as the whole cue engine in demo mode (no API keys).

const STOP = new Set(
  `the and for are but not you your yours with this that have has had was were will would could should can our ours
  they them their what when where which who whom why how about into from just like than then there here also very
  really more most some any all one two get got make made say said its it's i'm we're you're let lets ask tell
  want need think know yeah okay right sure well thing things kind sort lot bit going because been being does did
  don't doesn't isn't aren't wasn't over under after before mention`.split(/\s+/),
);

export function words(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9$%\s']/g, ' ')
    .split(/\s+/)
    .map((w) => w.replace(/^'+|'+$/g, ''))
    .filter((w) => w.length >= 3 && !STOP.has(w));
}

function stem(w: string) {
  return w.replace(/(ing|ed|es|s)$/, '');
}

/** Share of `a`'s keywords that appear in `b` (with loose stemming). */
export function overlap(a: string, b: string): number {
  const aw = [...new Set(words(a).map(stem))];
  if (aw.length === 0) return 0;
  const bw = new Set(words(b).map(stem));
  return aw.filter((w) => bw.has(w)).length / aw.length;
}

/** Keywords of `a` found in `b` that are long enough to be meaningful. */
export function strongHits(a: string, b: string): string[] {
  const bw = new Set(words(b).map(stem));
  return [...new Set(words(a).map(stem))].filter((w) => w.length >= 4 && bw.has(w));
}

/** Objection triggers are written as "price|cost|too expensive". */
export function triggerHit(trigger: string, text: string): boolean {
  const t = ` ${text.toLowerCase().replace(/[^a-z0-9\s]/g, ' ')} `;
  return trigger
    .split(/[|,]/)
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean)
    .some((phrase) => t.includes(` ${phrase} `) || t.includes(` ${phrase}s `));
}

export function looksLikeQuestion(text: string): boolean {
  return /\?\s*$/.test(text) || /^(how|what|why|when|where|who|which|can|could|do|does|is|are|will|would)\b/i.test(text.trim());
}
