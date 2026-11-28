import { config } from './config.js';
import type { Speaker } from './types.js';

// G2 / simulator audio: 16 kHz, signed 16-bit little-endian, mono, 100 ms frames.
export const SAMPLE_RATE = 16000;
const FRAME_SAMPLES = 1600; // 100 ms
const FRAME_MS = 100;

// Speech detection. The threshold follows the room instead of being fixed:
// noise floor = 10th percentile of frame levels over the last 10 s (calibrated from
// the first 2 s), speech = louder than 2x the floor (3x hid a normal voice over a
// steady laptop-mic hum of ~170 RMS: threshold ~450 vs speech averaging 400-900).
const CALIBRATION_FRAMES = 20; // first 2 s
const FLOOR_WINDOW_FRAMES = 100; // 10 s
const FLOOR_PERCENTILE = 0.1;
const THRESHOLD_RATIO = 2;
// "Clear speech" (used to decide what's worth sending and to spot hallucinations) is 1.5x the
// threshold = 3x the floor, so a voice that is heard also counts as clear.
const CLEAR_RATIO = 1.5;
const MIN_THRESHOLD = 60; // digital silence / very clean mics
const MAX_THRESHOLD = 1500; // never demand more than normal speech level

// Chunking into utterances for Whisper.
const PAD_FRAMES = 3; // keep 300 ms before and after speech
const END_SILENCE_FRAMES = 7; // 700 ms of quiet ends an utterance
const SOFT_MAX_FRAMES = 80; // past 8 s, cut at the next quiet frame
const HARD_MAX_FRAMES = 120; // never send more than 12 s at once
const MIN_VOICED_FRAMES = 2; // 200 ms: anything shorter is a click, not a word

type Role = 'self' | 'other' | 'unknown';

export interface Utterance {
  pcm: Int16Array;
  speaker: Speaker;
  voicedMs: number;
  /** Frames well above the threshold (1.5x, i.e. 3x the noise floor): real speech, not a noise bump. */
  strongVoicedMs: number;
  /** First and last voiced moment, in ms of mic audio since the call started. */
  startMs: number;
  endMs: number;
}

/** Debug output: "level" once per second of audio, "drop" whenever audio is thrown away. */
export type MicLog = (kind: 'level' | 'drop', msg: string) => void;

/** self/other come from G2 and are always trusted; unknown follows MIC_UNKNOWN_AS. */
export function roleToSpeaker(role: string | undefined, unknownAs: 'me' | 'them' = config.micUnknownAs): Speaker {
  if (role === 'self') return 'me';
  if (role === 'other') return 'them';
  return unknownAs;
}

function rms(samples: Int16Array) {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / Math.max(1, samples.length));
}

interface Frame { pcm: Int16Array; role: Role; level: number; voiced: boolean; strong: boolean; idx: number }

/**
 * Collects mic audio and cuts it into utterances at pauses, so each Whisper request is a
 * natural chunk of speech with a little padding on both sides.
 */
export class AudioChunker {
  talkMs = { me: 0, them: 0 };
  private rest = new Int16Array(0); // samples short of a full 100 ms frame
  private pending: { pcm: Int16Array; role: Role; level: number; idx: number }[] = []; // first 2 s, until calibrated
  private calibrated = false;
  private levels: number[] = []; // recent frame levels, for the noise floor
  private preroll: Frame[] = []; // quiet frames kept in front of the next utterance
  private speech: Frame[] = []; // the utterance being collected
  private quietRun = 0; // quiet frames since the last voiced frame
  private framesSeen = 0;
  private lastRole: Role = 'unknown';
  private frameIdx = 0; // frames received, for audio timestamps
  private sec = { sum: 0, peak: 0, voiced: 0, n: 0 };

  constructor(
    private unknownAs: 'me' | 'them' = config.micUnknownAs,
    private log: MicLog = () => {},
  ) {}

  get noiseFloor() {
    if (!this.levels.length) return 0;
    const sorted = [...this.levels].sort((a, b) => a - b);
    return sorted[Math.floor((sorted.length - 1) * FLOOR_PERCENTILE)];
  }

  /** True while an utterance is being collected (the speaker hasn't paused yet). */
  get inSpeech() {
    return this.speech.length > 0;
  }

  get threshold() {
    return Math.round(Math.min(MAX_THRESHOLD, Math.max(MIN_THRESHOLD, this.noiseFloor * THRESHOLD_RATIO)));
  }

  /** Push raw PCM bytes. Returns utterances that are ready to transcribe. */
  push(bytes: Buffer, role: Role): Utterance[] {
    this.lastRole = role;
    const ready: Utterance[] = [];
    const incoming = new Int16Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + (bytes.byteLength & ~1)));
    const samples = new Int16Array(this.rest.length + incoming.length);
    samples.set(this.rest);
    samples.set(incoming, this.rest.length);
    let off = 0;
    for (; off + FRAME_SAMPLES <= samples.length; off += FRAME_SAMPLES) {
      const u = this.frame(samples.slice(off, off + FRAME_SAMPLES), role);
      if (u) ready.push(...u);
    }
    this.rest = samples.slice(off);
    return ready;
  }

  /** Call end: send whatever speech is left, even without a closing pause. */
  flush(): Utterance | null {
    const out: Utterance[] = [];
    if (this.rest.length) {
      const last = this.frame(this.rest, this.lastRole);
      if (last) out.push(...last);
      this.rest = new Int16Array(0);
    }
    if (!this.calibrated) out.push(...this.calibrate());
    if (this.speech.length) {
      const u = this.cut('call ended');
      if (u) out.push(u);
    }
    if (out.length <= 1) return out[0] ?? null;
    // Rare: several pieces at once. Join them so nothing is lost.
    const pcm = new Int16Array(out.reduce((n, u) => n + u.pcm.length, 0));
    let o = 0;
    for (const u of out) {
      pcm.set(u.pcm, o);
      o += u.pcm.length;
    }
    return {
      pcm,
      speaker: out[out.length - 1].speaker,
      voicedMs: out.reduce((n, u) => n + u.voicedMs, 0),
      strongVoicedMs: out.reduce((n, u) => n + u.strongVoicedMs, 0),
      startMs: out[0].startMs,
      endMs: out[out.length - 1].endMs,
    };
  }

  private frame(pcm: Int16Array, role: Role): Utterance[] | null {
    const level = rms(pcm);
    const idx = this.frameIdx++;
    this.levels.push(level);
    if (this.levels.length > FLOOR_WINDOW_FRAMES) this.levels.shift();
    if (!this.calibrated) {
      this.pending.push({ pcm, role, level, idx });
      return this.pending.length >= CALIBRATION_FRAMES ? this.calibrate() : null;
    }
    const u = this.classify(pcm, role, level, idx);
    return u ? [u] : null;
  }

  /** First 2 s are held back, then judged against the noise floor they established. */
  private calibrate(): Utterance[] {
    this.calibrated = true;
    this.log('level', `calibrated on ${this.pending.length * FRAME_MS} ms: noise floor ${Math.round(this.noiseFloor)}, speech threshold ${this.threshold}`);
    const held = this.pending;
    this.pending = [];
    const out: Utterance[] = [];
    for (const f of held) {
      const u = this.classify(f.pcm, f.role, f.level, f.idx);
      if (u) out.push(u);
    }
    return out;
  }

  private classify(pcm: Int16Array, role: Role, level: number, idx: number): Utterance | null {
    const voiced = level > this.threshold;
    this.secondStats(level, voiced, role);
    const f: Frame = { pcm, role, level, voiced, strong: level > this.threshold * CLEAR_RATIO, idx };
    if (!this.speech.length) {
      if (!voiced) {
        this.preroll.push(f);
        if (this.preroll.length > PAD_FRAMES) this.preroll.shift();
        return null;
      }
      this.speech = [...this.preroll, f];
      this.preroll = [];
      this.quietRun = 0;
      return null;
    }
    this.speech.push(f);
    this.quietRun = voiced ? 0 : this.quietRun + 1;
    if (this.quietRun >= END_SILENCE_FRAMES) return this.cut('pause');
    if (this.speech.length >= HARD_MAX_FRAMES) return this.cut('12 s limit');
    if (this.speech.length >= SOFT_MAX_FRAMES && !voiced) return this.cut('long, cut at a short pause');
    return null;
  }

  /** Close the current utterance: keep 300 ms of trailing quiet, the rest seeds the next preroll. */
  private cut(reason: string): Utterance | null {
    const frames = this.speech;
    const extraQuiet = Math.max(0, this.quietRun - PAD_FRAMES);
    const body = frames.slice(0, frames.length - extraQuiet);
    this.preroll = frames.slice(frames.length - extraQuiet).slice(-PAD_FRAMES);
    this.speech = [];
    this.quietRun = 0;

    const voiced = body.filter((f) => f.voiced);
    const ms = body.length * FRAME_MS;
    if (voiced.length < MIN_VOICED_FRAMES) {
      this.log('drop', `dropped ${ms} ms chunk (${reason}): only ${voiced.length * FRAME_MS} ms above threshold ${this.threshold}, peak ${Math.round(Math.max(...body.map((f) => f.level)))}`);
      return null;
    }
    const counts: Record<Role, number> = { self: 0, other: 0, unknown: 0 };
    for (const f of voiced) counts[f.role]++;
    const role = Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0] as Role;
    const speaker = roleToSpeaker(role, this.unknownAs);
    // Talk time is the span from first to last voiced frame, not just the loud frames.
    const first = body.findIndex((f) => f.voiced);
    const last = body.length - 1 - [...body].reverse().findIndex((f) => f.voiced);
    this.talkMs[speaker === 'me' ? 'me' : 'them'] += (last - first + 1) * FRAME_MS;
    const pcm = new Int16Array(body.reduce((n, f) => n + f.pcm.length, 0));
    let o = 0;
    for (const f of body) {
      pcm.set(f.pcm, o);
      o += f.pcm.length;
    }
    const strongVoicedMs = body.filter((f) => f.strong).length * FRAME_MS;
    this.log('level', `utterance ${ms} ms (${reason}), ${voiced.length * FRAME_MS} ms voiced (${strongVoicedMs} ms clearly), speaker ${speaker}`);
    return {
      pcm,
      speaker,
      voicedMs: voiced.length * FRAME_MS,
      strongVoicedMs,
      startMs: body[first].idx * FRAME_MS,
      endMs: (body[last].idx + 1) * FRAME_MS,
    };
  }

  private secondStats(level: number, voiced: boolean, role: Role) {
    this.framesSeen++;
    const st = this.sec;
    st.sum += level;
    st.peak = Math.max(st.peak, level);
    st.n++;
    if (voiced) st.voiced++;
    if (st.n === 1000 / FRAME_MS) {
      this.log(
        'level',
        `${Math.round((this.framesSeen * FRAME_MS) / 1000)}s mic level avg ${Math.round(st.sum / st.n)} peak ${Math.round(st.peak)} | floor ${Math.round(this.noiseFloor)} threshold ${this.threshold} | voiced ${st.voiced * FRAME_MS} ms | role ${role}`,
      );
      this.sec = { sum: 0, peak: 0, voiced: 0, n: 0 };
    }
  }
}

export function toWav(pcm: Int16Array): Buffer {
  const dataLen = pcm.length * 2;
  const buf = Buffer.alloc(44 + dataLen);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataLen, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(SAMPLE_RATE, 24);
  buf.writeUInt32LE(SAMPLE_RATE * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataLen, 40);
  Buffer.from(pcm.buffer, pcm.byteOffset, dataLen).copy(buf, 44);
  return buf;
}

// Whisper sometimes "hears" these in near-silence or noise.
const ALWAYS_HALLUCINATION = [/thanks? (you )?for watching/i, /subtitles? by/i, /^\W*$/];
// Standalone sign-off words are only real if there was clear speech behind them.
const STANDALONE_HALLUCINATION = /^(thank you|thanks|thank you very much|bye|bye-bye|goodbye|you)[.!]?$/i;
export const MIN_CLEAR_SPEECH_MS = 600;
/** Below this, a chunk isn't sent to Whisper at all: boosted, it just makes Whisper echo its prompt. */
export const MIN_CLEAR_SPEECH_TO_SEND_MS = 200;
const ECHO_MAX_WORDS = 6;
const ECHO_TRUST_MS = 1500;

const FILLER = new Set('a an the is are was it its this that to of and or in on at for with so uh um i you we'.split(' '));
/** Content words only: filler like "is a" says nothing about whether Whisper is echoing. */
const wordsOf = (x: string) => (x.toLowerCase().match(/[a-z0-9']+/g) ?? []).filter((w) => !FILLER.has(w));

/** Returns why a transcript should be thrown away, or null to keep it. */
export function hallucinationReason(text: string, clearSpeechMs: number, prompt = ''): string | null {
  if (!text) return 'empty transcript';
  if (ALWAYS_HALLUCINATION.some((r) => r.test(text))) return `known Whisper hallucination "${text}"`;
  if (clearSpeechMs < ECHO_TRUST_MS) {
    // Whisper repeats its context prompt, or loops a phrase, when there's little real speech.
    const w = wordsOf(text);
    const known = new Set(wordsOf(prompt));
    if (prompt && w.length > 0 && w.length <= ECHO_MAX_WORDS && w.every((x) => known.has(x))) {
      return `"${text}" only repeats words from the Whisper context, with ${clearSpeechMs} ms of clear speech`;
    }
    if (/^(.{2,40}?)[\s,.]+(\1[\s,.]*)+$/i.test(text.trim())) return `"${text}" is a repeated phrase, likely a Whisper loop`;
  }
  if (STANDALONE_HALLUCINATION.test(text.trim()) && clearSpeechMs < MIN_CLEAR_SPEECH_MS) {
    return `standalone "${text}" with only ${clearSpeechMs} ms of clear speech (needs ${MIN_CLEAR_SPEECH_MS})`;
  }
  return null;
}

// ---------- gain ----------

const TARGET_RMS = 3000; // comfortable speech level for Whisper
const PEAK_LIMIT = 28000; // stay clear of clipping
const MAX_GAIN = 12;

/** Boost a quiet chunk toward normal speech level, never clipping and never turning it down. */
export function normalizeGain(pcm: Int16Array): { pcm: Int16Array; gain: number } {
  let sum = 0;
  let peak = 0;
  for (let i = 0; i < pcm.length; i++) {
    sum += pcm[i] * pcm[i];
    peak = Math.max(peak, Math.abs(pcm[i]));
  }
  const level = Math.sqrt(sum / Math.max(1, pcm.length));
  if (!level || !peak) return { pcm, gain: 1 };
  const gain = Math.max(1, Math.min(MAX_GAIN, TARGET_RMS / level, PEAK_LIMIT / peak));
  if (gain === 1) return { pcm, gain };
  const out = new Int16Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) out[i] = Math.round(pcm[i] * gain);
  return { pcm: out, gain };
}

/** How sure Whisper is that a chunk was speech (duration-weighted over its segments). */
export interface SttConfidence {
  avgLogprob: number; // ~-0.1 clear speech, below -1 mostly guessing
  noSpeechProb: number; // 0 speech .. 1 no speech
}

/**
 * Why a transcribed chunk is mostly noise and should be dropped, or null to keep it:
 * Whisper itself doubts it was speech, or it produced far too few words for the speech heard
 * (normal talk is ~2.5 words a second).
 */
export function noiseReason(text: string, voicedMs: number, c: SttConfidence | null): string | null {
  const n = text.split(/\s+/).filter((w) => /[a-z0-9]/i.test(w)).length;
  if (voicedMs >= 2500 && n / (voicedMs / 1000) < 0.6) return `only ${n} word(s) from ${(voicedMs / 1000).toFixed(1)} s of speech (noise)`;
  if (!c) return null;
  if (c.noSpeechProb > 0.6) return `Whisper says probably not speech (no_speech ${c.noSpeechProb.toFixed(2)})`;
  if (c.avgLogprob < -1) return `low confidence (avg_logprob ${c.avgLogprob.toFixed(2)})`;
  if (c.noSpeechProb > 0.4 && c.avgLogprob < -0.6) return `doubtful speech (no_speech ${c.noSpeechProb.toFixed(2)}, avg_logprob ${c.avgLogprob.toFixed(2)})`;
  return null;
}

export interface TranscribeOptions {
  /** Context for Whisper: meeting and the last ~200 chars of the conversation. */
  prompt?: string;
  /** Text Whisper tends to parrot (the meeting header). Defaults to the whole prompt. */
  echoGuard?: string;
  clearSpeechMs?: number;
  /** Voiced speech in the chunk, to compare with the number of words heard. */
  voicedMs?: number;
  log?: MicLog;
}

export async function transcribe(raw: Int16Array, opts: TranscribeOptions = {}): Promise<string> {
  const { prompt, echoGuard = prompt, clearSpeechMs = 1000, voicedMs = 0, log = () => {} } = opts;
  const { pcm, gain } = normalizeGain(raw);
  log('level', `sending ${Math.round(pcm.length / 16)} ms to ${config.sttModel}, gain x${gain.toFixed(1)}`);
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(toWav(pcm))], { type: 'audio/wav' }), 'chunk.wav');
  form.append('model', config.sttModel);
  form.append('language', 'en');
  form.append('response_format', 'verbose_json'); // per-segment confidence
  form.append('temperature', '0');
  if (prompt) form.append('prompt', prompt);
  const res = await fetch(`${config.sttBaseUrl}/audio/transcriptions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${config.sttKey}` },
    body: form,
  });
  if (!res.ok) throw new Error(`STT ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = (await res.json()) as { text?: string; segments?: { start: number; end: number; avg_logprob: number; no_speech_prob: number }[] };
  const text = (data.text || '').trim();
  const segs = data.segments || [];
  const total = segs.reduce((a, x) => a + Math.max(0.01, x.end - x.start), 0);
  const conf: SttConfidence | null = segs.length
    ? {
        avgLogprob: segs.reduce((a, x) => a + x.avg_logprob * Math.max(0.01, x.end - x.start), 0) / total,
        noSpeechProb: segs.reduce((a, x) => a + x.no_speech_prob * Math.max(0.01, x.end - x.start), 0) / total,
      }
    : null;
  const noise = text ? noiseReason(text, voicedMs, conf) : null;
  if (noise) {
    log('drop', `dropped transcript "${text}": ${noise}`);
    return '';
  }
  const why = hallucinationReason(text, clearSpeechMs, echoGuard);
  if (why) {
    log('drop', `dropped transcript: ${why}`);
    return '';
  }
  return text;
}
