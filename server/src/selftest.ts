// Quick checks that need no API keys: npm test
import assert from 'node:assert/strict';
import { AudioChunker, hallucinationReason, roleToSpeaker, SAMPLE_RATE, toWav } from './stt.js';
import { overlap, strongHits, triggerHit } from './match.js';
import { clampWords, decideReply, fitSay, matchReply, MAX_SAY_CHARS } from './reply.js';
import { LENS_WIDTH, liveBodyText } from '../../glasses/src/text.js';
import { demoMeeting } from './seed.js';

function tone(ms: number, amp: number) {
  const n = (SAMPLE_RATE * ms) / 1000;
  const a = new Int16Array(n);
  for (let i = 0; i < n; i++) a[i] = Math.round(amp * Math.sin((2 * Math.PI * 220 * i) / SAMPLE_RATE));
  return Buffer.from(a.buffer);
}

// Speech then a pause -> one utterance
const c = new AudioChunker();
let out = [];
for (let i = 0; i < 15; i++) out.push(...c.push(tone(100, 8000), 'other'));
for (let i = 0; i < 8; i++) out.push(...c.push(tone(100, 0), 'other'));
assert.equal(out.length, 1, 'pause should cut one utterance');
assert.equal(out[0].speaker, 'them');
assert.ok(c.talkMs.them >= 1400);

// Pure silence -> nothing
const c2 = new AudioChunker();
out = [];
for (let i = 0; i < 60; i++) out.push(...c2.push(tone(100, 0), 'self'));
assert.equal(out.length, 0, 'silence should not be sent to speech-to-text');

// Long speech without a pause -> cut at the 12 s limit
const c3 = new AudioChunker();
out = [];
for (let i = 0; i < 130; i++) out.push(...c3.push(tone(100, 8000), 'self'));
assert.ok(out.length >= 1, 'long speech should be cut into windows');

// Unknown speaker role follows MIC_UNKNOWN_AS; self/other never change
const asMe = new AudioChunker('me');
out = [];
for (let i = 0; i < 15; i++) out.push(...asMe.push(tone(100, 8000), 'unknown'));
for (let i = 0; i < 8; i++) out.push(...asMe.push(tone(100, 0), 'unknown'));
assert.equal(out[0]?.speaker, 'me', 'unknown mic audio counts as the wearer when set to me');
assert.ok(asMe.talkMs.me >= 1400 && asMe.talkMs.them === 0);
assert.equal(roleToSpeaker('unknown', 'them'), 'them');
assert.equal(roleToSpeaker('self', 'them'), 'me');
assert.equal(roleToSpeaker('other', 'me'), 'them');

assert.equal(toWav(new Int16Array(10)).length, 64);
assert.ok(triggerHit('price|too expensive', 'Honestly this feels too expensive for us'));
assert.ok(!triggerHit('price', 'I prize this'));
assert.ok(overlap('How do you make money?', 'so how do you guys make money') >= 0.5);
assert.ok(strongHits('Ask about their Q1 budget', "what's the budget looking like").length >= 1);

// Suggested reply priority: objection > FAQ > note > nothing
const demo = demoMeeting();
assert.deepEqual(matchReply(demo, 'this sounds expensive'), { source: 'objection', text: 'Under 1 closed deal a year pays for it', ref: 'o1' });
assert.equal(matchReply(demo, 'So how do you make money?')?.source, 'faq');
assert.equal(matchReply(demo, "what's your budget situation look like")?.source, 'note');
assert.equal(matchReply(demo, "what's your budget situation look like", { usedNoteIds: new Set(['n2']) }), null, 'a note is suggested once');

// With Claude on, notes are never keyword-matched: "first ten customers" is not "privacy-first tools".
const customers = 'How do you plan to get your first ten paying customers?';
assert.notEqual(matchReply(demo, customers, { notes: false })?.ref, 'n3', 'privacy-first note must not match');
assert.equal(matchReply(demo, customers, { notes: false }), null);
assert.equal(matchReply(demo, 'this sounds expensive', { notes: false })?.source, 'objection', 'objections stay instant with Claude on');
assert.equal(matchReply(demo, 'So how do you make money?', { notes: false })?.source, 'faq', 'FAQ stays instant with Claude on');
assert.equal(matchReply(demo, 'interesting, tell me more'), null);
assert.equal(clampWords('one two three four five six seven eight nine ten eleven twelve thirteen,'), 'one two three four five six seven eight nine ten eleven twelve');

// ---------- bug: SAY must answer the actual question ----------
// "glasses" triggers the hardware objection instantly, but the question is market size.
const tiny = "Honestly, I don't see people walking into sales meetings wearing smart glasses. Isn't the market tiny?";
const instant = matchReply(demo, tiny, { notes: false });
assert.equal(instant?.ref, 'o4', 'keyword objection still shows instantly');
const marketAnswer = 'Every sales team is the market; Gong hit a $7B valuation.';
assert.equal(decideReply(instant, { playbookAnswersIt: false, say: marketAnswer }), 'replace', 'Claude reply replaces a counter that misses the question');
assert.equal(decideReply(instant, { playbookAnswersIt: true, say: marketAnswer }), 'keep', 'a counter that answers the question stays');
assert.equal(decideReply(instant, { playbookAnswersIt: false, say: '' }), 'keep', 'no Claude reply: keep the counter rather than blank');
assert.equal(decideReply(null, { playbookAnswersIt: true, say: '' }), 'fallback');
assert.equal(decideReply(null, { playbookAnswersIt: false, say: marketAnswer }), 'replace');

// ---------- bug: the user's speech got dropped ----------
let seed = 1;
const noise = (ms: number, amp: number) => {
  const a = new Int16Array((SAMPLE_RATE * ms) / 1000);
  for (let i = 0; i < a.length; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    a[i] = Math.round(((seed / 0x7fffffff) * 2 - 1) * amp);
  }
  return a;
};
const mix = (...parts: Int16Array[]) => {
  const out = new Int16Array(parts[0].length);
  for (const p of parts) for (let i = 0; i < out.length; i++) out[i] += p[i];
  return Buffer.from(out.buffer);
};
const quietSpeech = (ms: number) => mix(noise(ms, 60), new Int16Array(tone(ms, 300).buffer.slice(0)));
const room = (ms: number) => Buffer.from(noise(ms, 60).buffer);

// Quiet mic (speech RMS ~210, under the old fixed 450 threshold) with room noise is still heard.
const quiet = new AudioChunker('me');
out = [];
for (let i = 0; i < 25; i++) out.push(...quiet.push(room(100), 'unknown')); // 2.5 s room noise: calibration
for (let i = 0; i < 20; i++) out.push(...quiet.push(quietSpeech(100), 'unknown')); // 2 s speech
for (let i = 0; i < 10; i++) out.push(...quiet.push(room(100), 'unknown'));
assert.equal(out.length, 1, 'quiet speech over room noise becomes one utterance');
assert.equal(out[0].speaker, 'me');
assert.ok(quiet.threshold < 300, `threshold adapts to the room (got ${quiet.threshold})`);
assert.ok(quiet.talkMs.me >= 1900, `talk time counts the whole utterance (got ${quiet.talkMs.me})`);
// 300 ms padding on both sides: 3 + 20 + 3 frames.
assert.equal(out[0].pcm.length, 26 * 1600, 'utterance keeps 300 ms before and after speech');

// Short answers ("Yes.", 300 ms) are kept.
const shortOne = new AudioChunker('me');
out = [];
for (let i = 0; i < 25; i++) out.push(...shortOne.push(room(100), 'unknown'));
for (let i = 0; i < 3; i++) out.push(...shortOne.push(quietSpeech(100), 'unknown'));
for (let i = 0; i < 10; i++) out.push(...shortOne.push(room(100), 'unknown'));
assert.equal(out.length, 1, 'a 300 ms utterance is not thrown away');

// A single 100 ms click is dropped, and the drop is logged with a reason.
const drops: string[] = [];
const click = new AudioChunker('me', (kind, msg) => kind === 'drop' && drops.push(msg));
out = [];
for (let i = 0; i < 25; i++) out.push(...click.push(room(100), 'unknown'));
out.push(...click.push(quietSpeech(100), 'unknown'));
for (let i = 0; i < 10; i++) out.push(...click.push(room(100), 'unknown'));
assert.equal(out.length, 0, 'a lone click is not speech');
assert.equal(drops.length, 1);
assert.match(drops[0], /above threshold/);

// Speech still going when the call ends is flushed, not lost.
const ending = new AudioChunker('me');
for (let i = 0; i < 25; i++) ending.push(room(100), 'unknown');
for (let i = 0; i < 15; i++) assert.equal(ending.push(quietSpeech(100), 'unknown').length, 0);
const tail = ending.flush();
assert.ok(tail && tail.voicedMs >= 1400, 'call end flushes the speech in the buffer');
// ...including a call shorter than the 2 s calibration (speech with natural gaps between words).
const brief = new AudioChunker('me');
for (let i = 0; i < 12; i++) brief.push(i % 4 === 3 ? room(100) : quietSpeech(100), 'unknown');
assert.ok(brief.flush(), 'a call shorter than calibration still flushes its speech');

// Real short replies survive the hallucination filter; near-silent ones don't.
assert.equal(hallucinationReason('Okay.', 800), null, '"Okay." from real speech is kept');
assert.equal(hallucinationReason('Thank you.', 900), null);
assert.ok(hallucinationReason('Thank you.', 200), 'a 200 ms "Thank you." is a hallucination');
assert.ok(hallucinationReason('Thanks for watching!', 3000));

// ---------- bug: SAY cut off mid-sentence ----------
const longSay = 'Sales reps blank mid-call and lose the deal. Closer whispers what to say back, live.';
assert.equal(fitSay(longSay), 'Sales reps blank mid-call and lose the deal.', 'keep the whole sentence that fits');
assert.equal(fitSay('Under 1 closed deal a year pays for it'), 'Under 1 closed deal a year pays for it', 'short replies untouched');
for (const t of [
  longSay,
  'We start with founders we know, then sales teams who pitch every single day of the week',
  'Gong reviews calls after they end, while Closer helps you in the moment with the exact words to use',
]) {
  const f = fitSay(t);
  assert.ok(f.split(' ').length <= 12, `max 12 words: "${f}"`);
  assert.ok(f.length <= MAX_SAY_CHARS, `max ${MAX_SAY_CHARS} chars: "${f}"`);
  assert.ok(!/\b(to|the|a|and|of|with|what)$/i.test(f), `no dangling word: "${f}"`);
  assert.ok(!f.endsWith('...'), 'no ellipsis');
  // On the lens: SAY wraps onto at most 2 lines and is never clipped.
  const body = liveBodyText('Isn\'t the market tiny?', f).split('\n');
  const sayLines = body.slice(body.findIndex((l) => l.startsWith('SAY:')));
  assert.ok(sayLines.length <= 2, `SAY fits 2 lines: ${JSON.stringify(sayLines)}`);
  assert.ok(sayLines.every((l) => l.length <= LENS_WIDTH && !l.endsWith('...')), `SAY not clipped: ${JSON.stringify(sayLines)}`);
}
// Worst case: 12 long words at the 88-char cap still fit 2 lens lines.
const worst = fitSay('abcdefghijk '.repeat(12));
assert.ok(liveBodyText('Hi', worst).split('\n').filter((l) => !l.startsWith('THEM')).filter(Boolean).every((l) => !l.endsWith('...')));

console.log('selftest ok');
