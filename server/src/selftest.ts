// Quick checks that need no API keys: npm test
import assert from 'node:assert/strict';
import { AudioChunker, hallucinationReason, normalizeGain, roleToSpeaker, SAMPLE_RATE, toWav } from './stt.js';
import { overlap, strongHits, triggerHit } from './match.js';
import { clampWords, composeSay, decideReply, fitSay, isWrapUp, matchReply, MAX_SAY_CHARS, MAX_SAY_WORDS, replyViolations, unsupportedNumbers } from './reply.js';
import { aimAsk, aimsOf, asksForDeclined, nextAimIndex } from './aims.js';
import { echoOfClient } from './transcript.js';
import { noiseReason } from './stt.js';
import { buildSttPrompt, mergeText, shouldMerge, STT_CONTEXT_CHARS, sttHeader } from './transcript.js';
import { emailMentionsUnsaid, emailProblems, unsaidFacts } from './followup.js';
import { buildPracticePrompt, DEFAULT_PERSONA, estimatedSpeechMs, MicGate, MUTE_TAIL_MS, practiceDue, scriptedLine, type PracticeState } from './practice.js';
import { config } from './config.js';
import type { Line, Session } from './types.js';
import { LENS_WIDTH, liveBodyText, themLines } from '../../glasses/src/text.js';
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
assert.equal(clampWords('one two three four five six seven eight nine ten eleven twelve thirteen,', 12), 'one two three four five six seven eight nine ten eleven twelve');

// ---------- bug: SAY must answer the actual question ----------
// "glasses" triggers the hardware objection instantly, but the question is market size.
const tiny = "Honestly, I don't see people walking into sales meetings wearing smart glasses. Isn't the market tiny?";
const instant = matchReply(demo, tiny, { notes: false });
assert.equal(instant?.ref, 'o4', 'keyword objection still shows instantly');
const marketAnswer = 'Every sales team is the market; Gong hit a $7B valuation.';
assert.equal(decideReply(instant, { playbookAnswersIt: false, say: marketAnswer }), 'replace', 'Claude reply replaces a counter that misses the question');
assert.equal(decideReply(instant, { playbookAnswersIt: true, say: marketAnswer }), 'replace', "Claude's closer version replaces even a fitting counter");
assert.equal(decideReply(instant, { playbookAnswersIt: false, say: '' }), 'keep', 'no Claude reply: keep the counter rather than blank');
assert.equal(decideReply(null, { playbookAnswersIt: true, say: '' }), 'fallback');
assert.equal(fitSay('Owners get 6 hours a week back. Want to see a rota built live?'), 'Owners get 6 hours a week back. Want to see a rota built live?', 'a fact plus a nudge (13 words) fits whole');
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
const longSay = 'Sales reps blank mid-call and lose the deal. Closer whispers exactly what to say back to the client, live.';
assert.equal(fitSay(longSay), 'Sales reps blank mid-call and lose the deal.', 'keep the whole sentence that fits');
assert.equal(fitSay('Under 1 closed deal a year pays for it'), 'Under 1 closed deal a year pays for it', 'short replies untouched');
for (const t of [
  longSay,
  'We start with founders we know, then sales teams who pitch every single day of the week',
  'Gong reviews calls after they end, while Closer helps you in the moment with the exact words to use',
]) {
  const f = fitSay(t);
  assert.ok(f.split(' ').length <= MAX_SAY_WORDS, `max ${MAX_SAY_WORDS} words: "${f}"`);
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

// ================= second live test =================

// A1. Quiet chunks are boosted toward speech level without clipping; loud ones are left alone.
{
  const quietPcm = new Int16Array(tone(1000, 300).buffer.slice(0));
  const { pcm: boosted, gain } = normalizeGain(quietPcm);
  const level = Math.sqrt(boosted.reduce((a, x) => a + x * x, 0) / boosted.length);
  assert.ok(gain > 8 && level > 2500 && level < 3500, `quiet chunk boosted to ~3000 RMS (gain ${gain.toFixed(1)}, rms ${Math.round(level)})`);
  assert.ok(Math.max(...boosted.map(Math.abs)) <= 28000, 'boost never clips');
  assert.equal(normalizeGain(new Int16Array(tone(500, 8000).buffer.slice(0))).gain, 1, 'loud speech is not turned up or down');
  assert.equal(normalizeGain(new Int16Array(1600)).gain, 1, 'digital silence is left alone');
  const spiky = new Int16Array(16000);
  spiky[100] = 20000;
  assert.ok(Math.max(...normalizeGain(spiky).pcm.map(Math.abs)) <= 28000, 'a single loud click limits the gain');
}

// A2. Whisper gets the meeting and the last ~200 chars of conversation as context.
{
  const lines: Line[] = Array.from({ length: 30 }, (_, i) => ({ t: i, speaker: i % 2 ? 'me' : 'them', text: `Sentence number ${i} about Closer and pilots.` }));
  const prompt = buildSttPrompt(demo, lines);
  assert.ok(prompt.startsWith('Meeting: Pitch: Closer to investors, with TVM Ventures partner.'), prompt);
  assert.ok(prompt.endsWith('Sentence number 29 about Closer and pilots.'), 'ends with the latest words');
  assert.ok(prompt.length <= 80 + STT_CONTEXT_CHARS, `about 200 chars of talk (${prompt.length})`);
  assert.ok(!/^\S*\d+ about/.test(prompt.split('.').slice(2).join('.').trim()) , 'tail starts on a whole word');
  assert.equal(buildSttPrompt(demo, []), 'Meeting: Pitch: Closer to investors, with TVM Ventures partner.');
}

// A3. Full whisper-large-v3 by default (configurable with STT_MODEL).
if (!process.env.STT_MODEL) assert.equal(config.sttModel, 'whisper-large-v3');

// A4. "me" chunks split by a short pause join into one line; finished sentences don't.
{
  const t: Line[] = [{ t: 0, speaker: 'me', text: 'Sales reps blank mid-call' }];
  const prev = { lineIndex: 0, endMs: 5000 };
  assert.ok(shouldMerge(t, prev, { speaker: 'me', startMs: 6200 }), '1.2 s gap, no full stop: join');
  assert.ok(!shouldMerge(t, prev, { speaker: 'me', startMs: 6600 }), '1.6 s gap: new line');
  assert.ok(!shouldMerge(t, prev, { speaker: 'them', startMs: 5500 }), 'only "me" chunks join');
  assert.ok(!shouldMerge([{ t: 0, speaker: 'me', text: 'We lose the deal.' }], prev, { speaker: 'me', startMs: 5500 }), 'ended with "." : new line');
  assert.ok(!shouldMerge([{ t: 0, speaker: 'me', text: 'Is it live?' }], prev, { speaker: 'me', startMs: 5500 }), 'ended with "?" : new line');
  assert.ok(!shouldMerge([...t, { t: 1, speaker: 'them', text: 'Go on' }], prev, { speaker: 'me', startMs: 5500 }), 'client spoke in between: new line');
  assert.ok(!shouldMerge(t, null, { speaker: 'me', startMs: 5500 }));
  assert.equal(mergeText('Sales reps blank mid-call', 'And lose the deal.'), 'Sales reps blank mid-call and lose the deal.');
  assert.equal(mergeText('So,', 'I think so.'), 'So I think so.', '"I" stays capitalized');
}
// The chunker reports audio timing for that: voiced span in ms since the call started.
{
  const timing = new AudioChunker('me');
  const got: ReturnType<typeof timing.push> = [];
  for (let i = 0; i < 25; i++) got.push(...timing.push(room(100), 'unknown'));
  for (let i = 0; i < 10; i++) got.push(...timing.push(quietSpeech(100), 'unknown'));
  for (let i = 0; i < 10; i++) got.push(...timing.push(room(100), 'unknown'));
  assert.equal(got.length, 1);
  assert.equal(got[0].startMs, 2500);
  assert.equal(got[0].endMs, 3500);
  assert.ok(got[0].strongVoicedMs >= 900, `quiet speech over room noise counts as clear speech (${got[0].strongVoicedMs})`);
}

// A5. Standalone "Thank you." / "Thanks." / "Bye." / "You." need 600 ms of clear speech.
for (const w of ['Thank you.', 'Thanks.', 'Bye.', 'You.', 'thank you', 'Bye!']) {
  assert.ok(hallucinationReason(w, 500), `"${w}" from 500 ms is dropped`);
  assert.equal(hallucinationReason(w, 600), null, `"${w}" from 600 ms of clear speech is kept`);
}
assert.equal(hallucinationReason('Thank you, that makes sense.', 300), null, 'only standalone sign-offs are suspect');
assert.equal(hallucinationReason('Okay.', 300), null, '"Okay." is a real answer');
// Whisper echoing its context prompt over faint noise (seen live: "Pitch is a", "Pitch is a pitch is a").
{
  const ctx = 'Meeting: Pitch: Closer to investors, with TVM Ventures partner.';
  assert.ok(hallucinationReason('Pitch is a', 300, ctx), '"Pitch is a" over noise is an echo of the meeting title');
  assert.ok(hallucinationReason('Pitch.', 300, ctx), 'a bare echo of the meeting title is dropped');
  assert.ok(hallucinationReason('Closer to investors.', 1000, ctx), 'echo with little clear speech is dropped');
  assert.ok(hallucinationReason('Pitch is a pitch is a', 100, ctx), 'a looping phrase is dropped');
  assert.equal(hallucinationReason('Closer to investors.', 2000, ctx), null, 'the same words with real speech behind them are kept');
  assert.equal(hallucinationReason('We help sales reps close more deals.', 400, ctx), null, 'new words are never an echo');
}

// B6. Next steps / wrap-up: SAY asks for the meeting goal.
for (const q of ['So what are the next steps?', "What's next?", 'Where do we go from here?', 'What do you need from us?', "We're out of time, let's wrap this up."]) {
  assert.ok(isWrapUp(q), `wrap-up: "${q}"`);
}
for (const q of ["Isn't the market tiny?", 'How do you make money?', 'Next, tell me about the team.']) assert.ok(!isWrapUp(q), `not a wrap-up: "${q}"`);
assert.equal(aimAsk('Get a follow-up call this week'), 'Can we get a follow-up call this week?');
assert.equal(aimAsk('Book a paid pilot.'), 'Can we book a paid pilot?');
assert.ok(aimAsk('').length > 0);

// B7. A Claude reply with a number that isn't in the playbook or the call is made up.
{
  const sources = 'Gong hit a $7B valuation. $20 per seat per month. Ask: pilot with 10 sales teams. About 2 to 4 seconds';
  assert.deepEqual(unsupportedNumbers('Gong hit a $7B valuation.', sources), []);
  assert.deepEqual(unsupportedNumbers('Pilot with 10 sales teams at $20 a seat.', sources), []);
  assert.deepEqual(unsupportedNumbers('We raised $2M and have 40 customers.', sources), ['$2M', '40']);
  assert.deepEqual(unsupportedNumbers('No numbers here.', sources), []);
}

// C8. The follow-up email only recaps what was said; unsaid playbook facts are flagged.
{
  const call = {
    transcript: [
      { t: 0, speaker: 'them', text: "Isn't the market tiny? Nobody wears glasses." },
      { t: 1, speaker: 'me', text: 'Every sales team is the market. Gong hit a $7B valuation.' },
      { t: 2, speaker: 'me', text: 'Sales reps blank mid-call and lose the deal.' },
    ],
  } as unknown as Session;
  const unsaid = unsaidFacts(demo, call);
  assert.ok(unsaid.includes('Also runs on phone mic. G2 is the best version'), 'never said: phone mic');
  assert.ok(!unsaid.includes('Problem: you blank mid-call and lose the deal'), 'said: the problem');
  assert.ok(!unsaid.includes('Market: every sales team, Gong hit a $7B valuation'), 'said: the market');
  const leaky = 'Hi, thanks for today. As I mentioned, Closer also runs on a phone mic, and G2 is the best version.';
  assert.deepEqual(emailMentionsUnsaid(leaky, unsaid), ['Also runs on phone mic. G2 is the best version']);
  assert.deepEqual(emailMentionsUnsaid('Hi, thanks for your time. Every sales team is the market.', unsaid), []);
}

// D. Practice mode: when the client speaks.
{
  const base: PracticeState = {
    on: true, live: true, busy: false, sttPending: 0, inSpeech: false,
    now: 10_000, startedAt: 0, muteUntil: 0, transcript: [], lastActivityAt: 0,
  };
  assert.equal(practiceDue({ ...base, now: 2500 }), null, 'not during the 2 s calibration');
  assert.equal(practiceDue({ ...base, now: 3000 }), 'opening', 'opens ~3 s into the call');
  assert.equal(practiceDue({ ...base, on: false }), null, 'off: never speaks');
  const afterMe = { ...base, transcript: [{ speaker: 'them', bot: true }, { speaker: 'me' }] as Line[], lastActivityAt: 9000 };
  assert.equal(practiceDue(afterMe), null, 'waits until the user has been quiet 1.5 s');
  assert.equal(practiceDue({ ...afterMe, lastActivityAt: 8500 }), 'normal', 'answers after 1.5 s of quiet');
  assert.equal(practiceDue({ ...afterMe, lastActivityAt: 0, inSpeech: true }), null, 'never talks over the user');
  assert.equal(practiceDue({ ...afterMe, lastActivityAt: 0, sttPending: 1 }), null, 'waits for the last words to be transcribed');
  assert.equal(practiceDue({ ...afterMe, lastActivityAt: 0, muteUntil: 20_000 }), null, 'not while its voice is playing');
  assert.equal(practiceDue({ ...base, transcript: [{ speaker: 'them', bot: true }] as Line[] }), null, 'waits for the user to answer');
  const exchanges = (n: number) => Array.from({ length: n }, () => [{ speaker: 'them', bot: true }, { speaker: 'me' }]).flat() as Line[];
  assert.equal(practiceDue({ ...base, transcript: exchanges(6) }), 'wrap-up', 'after 6 exchanges: asks about next steps');
  assert.equal(practiceDue({ ...base, transcript: exchanges(7) }), 'closing');
  assert.equal(practiceDue({ ...base, transcript: exchanges(8) }), null, 'then stops');
  const prompt = buildPracticePrompt(demo, DEFAULT_PERSONA, [], 'opening');
  assert.match(prompt, /skeptical VC from TVM Ventures/);
  assert.match(prompt, /STAGE: opening/);
  assert.match(scriptedLine(demo, [], 'wrap-up'), /next steps/, 'demo-mode script also wraps up');
}

// Long client lines (practice mode makes plenty): THEM shows the question they ended on.
{
  const long = "Thanks for coming in. I've got about fifteen minutes, so skip the vision slide. What do you actually do, and who's paying you for it today?";
  const shown = themLines(long);
  assert.ok(shown.length <= 2, JSON.stringify(shown));
  assert.ok(shown.join(' ').endsWith("who's paying you for it today?"), `ends with the question: ${JSON.stringify(shown)}`);
  assert.ok(shown[0].startsWith('THEM: ...'), 'marks that the start was cut');
  assert.deepEqual(themLines("Isn't the market tiny?"), ["THEM: Isn't the market tiny?"], 'short lines are unchanged');
  const oneLong = 'So walk me through exactly how a rep is supposed to glance at a tiny green lens in the middle of a tense negotiation without losing the thread of what the buyer is saying to them';
  const t = themLines(oneLong);
  assert.ok(t.length <= 2 && t.join(' ').endsWith('saying to them'), `one long sentence keeps its end: ${JSON.stringify(t)}`);
}

// ================= practice call: mic never came back =================

// The mute always ends: on "finished" (+500 ms), or by the text-length timeout if that never arrives.
{
  const logs: string[] = [];
  const gate = new MicGate((m) => logs.push(m));
  const line = 'Thanks for coming in. What does Shiftly actually do, and why would an owner switch?';
  gate.mute(0, estimatedSpeechMs(line), 'client line sent');
  assert.match(logs[0], /mic MUTED/);
  assert.ok(!gate.admit(1000, 400), 'muted while the voice plays');
  gate.mute(2000, MUTE_TAIL_MS, 'client voice finished');
  assert.equal(MUTE_TAIL_MS, 1000, 'the mic stays off 1 s after the voice ends (audio arrives late)');
  assert.ok(!gate.admit(2900, 400), 'still muted in the 1 s tail');
  assert.ok(gate.admit(3000, 400), 'mic back 1 s after the voice ends');
  assert.match(logs[logs.length - 1], /mic UNMUTED after 3\.0 s \(ignored 800 ms/);

  // The page never reports "finished" (onend lost): the mute still ends by itself.
  const lost = new MicGate();
  lost.mute(0, estimatedSpeechMs(line) + 1000, 'client voice started');
  assert.ok(!lost.admit(5000, 400));
  assert.ok(lost.admit(estimatedSpeechMs(line) + 1000, 400), 'ends at the text-length timeout');
  assert.ok(estimatedSpeechMs(line) < 10_000, 'a 15-word line mutes for under 10 s, never 30');
}

// Two prep tabs speak the same line; one ends early (or has no audio). The mic stays muted
// until the other finishes too: otherwise the voice gets transcribed as "me" (seen in testing).
{
  const gate = new MicGate();
  gate.newLine(0, 10_000);
  gate.voiceStarted(800, 'tabA-1', 9000);
  gate.voiceStarted(900, 'tabB-1', 9000);
  gate.voiceFinished(950, 'tabB-1', MUTE_TAIL_MS); // tab B: no audio, "finished" at once
  assert.ok(!gate.admit(3000, 400), 'still muted while tab A plays the voice');
  gate.voiceFinished(6000, 'tabA-1', MUTE_TAIL_MS);
  assert.ok(!gate.admit(6900, 400), '1 s tail');
  assert.ok(gate.admit(7000, 400), 'mic back once every tab finished');
  // A tab that starts and never finishes can't hold the mic past the line's timeout.
  gate.newLine(10_000, 5000);
  gate.voiceStarted(10_500, 'tabA-2', 6000);
  assert.ok(gate.admit(16_600, 400), 'timeout still frees the mic');
  // A throttled background tab that keeps (re)starting late can't push it past the line's deadline
  // (seen in testing: a second Chrome tab held the mic for 42 s and the user's answer was lost).
  gate.newLine(20_000, 8000); // deadline 20 000 + 8000 + 3000 = 31 000
  gate.voiceStarted(21_000, 'fg', 9000);
  gate.voiceStarted(27_000, 'bg', 9000);
  gate.voiceStarted(30_000, 'bg2', 9000);
  assert.ok(!gate.admit(30_900, 400), 'muted up to the deadline');
  assert.ok(gate.admit(31_000, 400), 'never past the line deadline');
}

// Audio during the mute never reaches the noise floor, so a quiet voice afterwards is still heard.
{
  const gate = new MicGate();
  const chunker = new AudioChunker('me');
  const got: ReturnType<typeof chunker.push> = [];
  const feed = (now: number, buf: Buffer) => { if (gate.admit(now, 100)) got.push(...chunker.push(buf, 'unknown')); };
  let now = 0;
  for (let i = 0; i < 30; i++) feed((now += 100), room(100)); // 3 s of room: floor ~35
  const floorBefore = chunker.noiseFloor;
  gate.mute(now, 8000, 'client voice');
  const speakers = () => Buffer.from(new Int16Array(tone(100, 3000).buffer.slice(0)).buffer); // loud voice bleed
  for (let i = 0; i < 70; i++) feed((now += 100), speakers()); // 7 s, inside the 8 s mute
  assert.equal(chunker.noiseFloor, floorBefore, 'the client voice did not move the noise floor');
  assert.equal(got.length, 0, 'the client voice was not transcribed as me');
  now += 8000;
  for (let i = 0; i < 15; i++) feed((now += 100), quietSpeech(100)); // the user answers, quietly
  for (let i = 0; i < 10; i++) feed((now += 100), room(100));
  assert.equal(got.length, 1, "the user's quiet answer after the voice is transcribed");
  assert.equal(got[0].speaker, 'me');
}

// A steady laptop-mic hum (~170 RMS) must not hide a normal voice (seen live: threshold 450).
{
  const hum = (ms: number) => mix(noise(ms, 300), new Int16Array((SAMPLE_RATE * ms) / 1000));
  const voice = (ms: number) => mix(noise(ms, 300), new Int16Array(tone(ms, 700).buffer.slice(0)));
  const c = new AudioChunker('me');
  const got: ReturnType<typeof c.push> = [];
  for (let i = 0; i < 40; i++) got.push(...c.push(hum(100), 'unknown'));
  for (let i = 0; i < 15; i++) got.push(...c.push(voice(100), 'unknown'));
  for (let i = 0; i < 10; i++) got.push(...c.push(hum(100), 'unknown'));
  assert.equal(got.length, 1, `voice ~2.5x the hum is heard (threshold ${c.threshold})`);
  assert.ok(got[0].strongVoicedMs >= 600, `and counts as clear speech (${got[0].strongVoicedMs} ms)`);
}

// The echo guard only compares with the meeting header: words you already said can come back.
assert.equal(hallucinationReason('Whistle', 300, sttHeader(demo)), null, 'a word from earlier in the call is not an echo');
assert.ok(hallucinationReason('Pitch.', 300, sttHeader(demo)), 'the meeting title still is');

// ================= third practice call =================

// 1. Aims: up to 3, in order; SAY asks for the next one not achieved.
{
  const shiftly = {
    goal: 'Book a partner meeting next week',
    aims: ['Book a partner meeting next week', 'Get them to commit to a $250K ticket', 'Learn their decision process', 'A fourth aim is ignored'],
  };
  assert.deepEqual(aimsOf(shiftly), shiftly.aims.slice(0, 3), 'at most 3 aims');
  assert.deepEqual(aimsOf({ goal: 'Get a follow-up call this week' }), ['Get a follow-up call this week'], 'old meetings: the goal is the aim');
  assert.equal(nextAimIndex(shiftly.aims.slice(0, 3), []), 0);
  assert.equal(nextAimIndex(shiftly.aims.slice(0, 3), [0]), 1, 'after the meeting is booked, go for the ticket');
  assert.equal(nextAimIndex(shiftly.aims.slice(0, 3), [0, 1, 2]), -1);
  assert.equal(aimAsk('Book a partner meeting next week'), 'Can we book a partner meeting next week?');
  assert.equal(aimAsk('Get them to commit to a $250K ticket'), 'Would you commit to a $250K ticket?');
  assert.equal(aimAsk('Learn their decision process'), 'Can you walk me through your decision process?');
}

// 2. No promises: replies with invented dates, deadlines, deliverables, discounts or numbers are rejected.
{
  const src = {
    knowledge: ['Book a partner meeting next week', 'Get them to commit to a $250K ticket', '$21K MRR, growing 18% a month', '140 paying restaurants, mostly in UAE and Saudi', '$149 a month, saves about $1,200 in overtime'].join('\n'),
    call: "client: $21K across 140 restaurants is about $150 each, right?",
  };
  const rejected = [
    'Want the new versus expansion split by Friday?', // seen live
    "Fair. I'll send you the baseline and measurement method by Friday.", // seen live
    'Let me check and get back to you tomorrow.',
    "I\u2019ll have it to you within 48 hours.",
    'We can share the cohort data after the call.',
    'Happy to give you 20% off the first year.',
    'We can do a free pilot for a month.',
    'We raised $2M and have 40 customers.',
    'Most growth is new logos, about 70% of it.',
    "We'll have the Saudi numbers ready on March 3.",
  ];
  for (const r of rejected) assert.ok(replyViolations(r, src).length > 0, `rejected: "${r}"`);
  const allowed = [
    "Don't have that split on hand, but growth is 18% a month.",
    'Can we book a partner meeting next week?',
    'Yes, about $150 each. Would you commit to a $250K ticket?',
    '140 paying restaurants at $149 a month. Worth a partner meeting next week?',
  ];
  for (const r of allowed) assert.deepEqual(replyViolations(r, src), [], `allowed: "${r}"`);
  // Accepting a day the client proposed is not a promise (was wrongly rejected in testing)...
  const proposed = { ...src, call: "client: Fine, let's do a partner meeting next Tuesday. Our IC meets Mondays." };
  assert.deepEqual(replyViolations("Tuesday works, let's lock it in. Who else should join?", proposed), []);
  assert.deepEqual(replyViolations('Who else sits on the Monday IC?', proposed), []);
  // ...but a deliverable is still a promise, even on a day the client named.
  assert.ok(replyViolations("Sure, I'll send the cohort data by Tuesday.", proposed).length > 0);
}

// The follow-up email promises nothing the user didn't say (seen: "I will send you the cohort data
// by Friday", "I will follow up shortly", when only the client had asked).
{
  const call = {
    transcript: [
      { t: 0, speaker: 'them', text: 'Can you send me the cohort data by Friday?' },
      { t: 1, speaker: 'me', text: 'Can we book a partner meeting next week?' },
      { t: 2, speaker: 'them', text: "Fine, let's do a partner meeting next Tuesday." },
    ],
  } as unknown as Session;
  const promising = 'Hi, thanks for today. We will meet your partners next Tuesday. I will send you the cohort data by Friday. I will follow up shortly to confirm.';
  const problems = emailProblems(demo, call, promising, []);
  assert.ok(problems.some((p) => /i will send/.test(p)), JSON.stringify(problems));
  assert.ok(problems.some((p) => /follow up/.test(p)), JSON.stringify(problems));
  const honest = 'Hi, thanks for today. We agreed to meet your partners next Tuesday. You asked for the cohort data.';
  assert.deepEqual(emailProblems(demo, call, honest, []), []);
}

// 3. Speaker echo: the client's voice transcribed as "me" is dropped; a real answer isn't.
{
  const t: Line[] = [
    { t: 0, speaker: 'me', text: 'Growing 18% a month, and all 140 are paying.' },
    { t: 1, speaker: 'them', bot: true, text: "18% a month is strong, if it's real. What's the revenue behind it, and how much of that growth is new logos versus existing customers expanding?" },
  ];
  assert.ok(echoOfClient('of that growth is new logos versus existing customers expanding?', t), 'seen live: dropped');
  assert.ok(echoOfClient("What's the revenue behind it?", t), 'a short echo with 3+ words is dropped too');
  assert.equal(echoOfClient('21,000 MRR, growing 18% a month, mostly new restaurants.', t), null, 'a real answer that reuses a few words is kept');
  assert.equal(echoOfClient('New logos.', t), null, 'too short to tell: kept');
  assert.equal(echoOfClient('of that growth is new logos versus existing customers expanding?', [t[0]]), null, 'no client line: nothing to echo');
}

// Noise chunks: low Whisper confidence or far too few words for the speech heard.
{
  const sure = { avgLogprob: -0.13, noSpeechProb: 0 }; // measured on real speech
  assert.equal(noiseReason('Restaurant managers waste six hours a week on staff rotas.', 3300, sure), null);
  assert.ok(noiseReason('Thank you.', 6000, sure), '2 words from 6 s of "speech" is noise');
  assert.equal(noiseReason('Yes.', 400, sure), null, 'a short answer is fine');
  assert.ok(noiseReason('Okay so the', 1500, { avgLogprob: -1.3, noSpeechProb: 0.2 }), 'low confidence');
  assert.ok(noiseReason('Hmm.', 1000, { avgLogprob: -0.4, noSpeechProb: 0.8 }), 'Whisper says not speech');
  assert.equal(noiseReason('Growing fast.', 900, null), null, 'no confidence data: judged on length only');
}

// Every SAY = answer + nudge toward the next aim; the nudge survives trimming.
{
  assert.equal(composeSay('Owners get 6 hours a week back', 'Want to see a rota built live'), 'Owners get 6 hours a week back. Want to see a rota built live?');
  const long = composeSay('It is $21K total MRR across all 140 paying restaurants in UAE and Saudi today', 'Worth a partner meeting next week?');
  assert.ok(long.endsWith('Worth a partner meeting next week?'), `nudge kept: "${long}"`);
  assert.ok(long.split(' ').length <= MAX_SAY_WORDS && long.length <= MAX_SAY_CHARS + 2, `fits the lens: "${long}"`);
  // Seen in testing: a long nudge squeezed the answer to "$21K is total MRR across." Now the answer
  // stays whole and the nudge falls back to the plain aim question.
  const squeezed = composeSay('$21K is total MRR across all 140 restaurants.', 'Want the retention breakdown in a partner meeting?', 'Can we book a partner meeting next week?');
  assert.equal(squeezed, '$21K is total MRR across all 140 restaurants. Can we book a partner meeting next week?');
  assert.ok(squeezed.length <= MAX_SAY_CHARS);
  const body = liveBodyText('Is it total MRR?', squeezed).split('\n');
  assert.ok(body.slice(body.findIndex((l) => l.startsWith('SAY:'))).every((l) => !l.endsWith('...')), 'fits 2 lens lines unclipped');
  assert.equal(composeSay('140 paying restaurants.', ''), '140 paying restaurants.', 'no nudge: just the answer');
  // Seen in testing: "Makes sense, the IC and two partners need." Cut at a clause instead.
  assert.equal(
    composeSay('Makes sense, the IC and two partners need to sign off on every new deal.', 'Would you commit to a $250K ticket at this stage?', 'Would you commit to a $250K ticket?'),
    'Makes sense. Would you commit to a $250K ticket?',
  );
  assert.equal(fitSay(long), long, 'setReply keeps it whole');
  // Seen in the demo run: "saves about $1." and "the seed round is $1." The comma in $1,200
  // and the point in $1.5M are not clause breaks.
  const price = composeSay("It's $149 a month, and it saves about $1,200 in overtime.", 'Want to see a rota built live?', 'Can we book a partner meeting next week?');
  assert.ok(!/\$1\.(\s|$)/.test(price) && !/\$1,(\s|$)/.test(price), `number cut: ${price}`);
  assert.equal(price, "It's $149 a month. Want to see a rota built live?");
  const seed = composeSay("Tuesday's great, and the seed round is $1.5M for 18 months of runway.", 'Who else joins that partner vote?');
  assert.ok(!/\$1\.(\s|$)/.test(seed), `number cut: ${seed}`);
}

// A tab that starts the line after every tab already finished can't re-mute the mic
// (seen in testing: it cut the first 1.6 s of the user's answer).
{
  const gate = new MicGate();
  gate.newLine(0, 12_000);
  gate.voiceStarted(1000, 'front-1', 12_000);
  gate.voiceFinished(9000, 'front-1', MUTE_TAIL_MS);
  assert.ok(gate.admit(10_000, 400), 'mic back after the 1 s tail');
  gate.voiceStarted(10_200, 'background-1', 12_000); // late tab
  assert.ok(gate.admit(10_600, 400), 'the user answering is not muted by the late tab');
  gate.newLine(30_000, 8000);
  gate.voiceStarted(30_500, 'front-2', 8000);
  assert.ok(!gate.admit(31_000, 400), 'the next line mutes as usual');
}

// Short echo fragments: the tail of the client's voice right after the mute (all seen in testing).
{
  const client = (text: string): Line[] => [{ t: 0, speaker: 'me', text: 'Earlier answer.' }, { t: 1, speaker: 'them', bot: true, text }];
  const seen: [string, string][] = [
    ['Using a spreadsheet.', 'What does Shiftly actually do, and why would a restaurant owner pay for it instead of using a spreadsheet?'],
    ['was measured.', "How many paying locations is that, and you still haven't told me if the six hours was measured."],
    ['Need from us to move?', 'Also, who decides on a $250K check, and what do you need from us to move?'],
  ];
  for (const [frag, line] of seen) assert.ok(echoOfClient(frag, client(line)), `echo dropped: "${frag}"`);
  assert.equal(echoOfClient('Yes, it was measured.', [...client('Was it measured?'), { t: 2, speaker: 'me', text: 'Let me think.' }]), null, 'not the first thing after the client line: kept');
  assert.equal(echoOfClient('Mostly UAE.', client('Where are your customers, UAE or Saudi?')), null, 'a word not in their line ("mostly"): a real answer, kept');
}

// After a refusal, SAY moves on to the next aim (seen: "Too early for a ticket" was followed by
// "Would you commit to a $250K ticket?").
{
  const aims = ['Book a partner meeting next week', 'Get them to commit to a $250K ticket', 'Learn their decision process'];
  assert.equal(nextAimIndex(aims, [0], [1]), 2, 'meeting booked, ticket declined: go for the decision process');
  assert.equal(nextAimIndex(aims, [], [0]), 1, 'a declined first aim is skipped');
  assert.equal(nextAimIndex(aims, [0, 2], [1]), -1, 'nothing open: no aim to push');
  assert.equal(aimAsk(''), 'What would a good next step look like for you?', 'wrap-up with no open aim does not re-ask a declined one');
  assert.ok(asksForDeclined('Would you commit to a $250K ticket?', aims, [1]), 'the nudge from the live test is caught');
  assert.ok(asksForDeclined('Ready to commit on the ticket?', aims, [1]));
  assert.ok(!asksForDeclined('Who signs off on new deals?', aims, [1]), 'moving to the decision process is fine');
  assert.ok(!asksForDeclined('Would you commit to a $250K ticket?', aims, []), 'not declined: asking is fine');
}

console.log('selftest ok');
