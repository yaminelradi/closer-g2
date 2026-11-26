// Quick checks that need no API keys: npm test
import assert from 'node:assert/strict';
import { AudioChunker, SAMPLE_RATE, toWav } from './stt.js';
import { overlap, strongHits, triggerHit } from './match.js';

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

// Long speech -> cut at 5 s
const c3 = new AudioChunker();
out = [];
for (let i = 0; i < 60; i++) out.push(...c3.push(tone(100, 8000), 'self'));
assert.ok(out.length >= 1, 'long speech should be cut into windows');

assert.equal(toWav(new Int16Array(10)).length, 64);
assert.ok(triggerHit('price|too expensive', 'Honestly this feels too expensive for us'));
assert.ok(!triggerHit('price', 'I prize this'));
assert.ok(overlap('How do you make money?', 'so how do you guys make money') >= 0.5);
assert.ok(strongHits('Ask about their Q1 budget', "what's the budget looking like").length >= 1);

console.log('selftest ok');
