// Quick checks that need no API keys: npm test
import assert from 'node:assert/strict';
import { AudioChunker, roleToSpeaker, SAMPLE_RATE, toWav } from './stt.js';
import { overlap, strongHits, triggerHit } from './match.js';
import { clampWords, matchReply } from './reply.js';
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

// Long speech -> cut at 5 s
const c3 = new AudioChunker();
out = [];
for (let i = 0; i < 60; i++) out.push(...c3.push(tone(100, 8000), 'self'));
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

console.log('selftest ok');
