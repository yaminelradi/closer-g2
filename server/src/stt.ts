import { config } from './config.js';
import type { Speaker } from './types.js';

// G2 / simulator audio: 16 kHz, signed 16-bit little-endian, mono.
export const SAMPLE_RATE = 16000;
const FRAME_SAMPLES = 1600; // 100 ms
const SILENCE_RMS = 450; // below this a 100 ms frame counts as silence
const MAX_WINDOW_MS = 5000; // always flush after this much audio
const MIN_SPEECH_MS = 800; // ignore windows with less speech than this
const TRAILING_SILENCE_MS = 700; // flush early after a pause

type Role = 'self' | 'other' | 'unknown';

export interface Utterance { pcm: Int16Array; speaker: Speaker }

/** self/other come from G2 and are always trusted; unknown follows MIC_UNKNOWN_AS. */
export function roleToSpeaker(role: string | undefined, unknownAs: 'me' | 'them' = config.micUnknownAs): Speaker {
  if (role === 'self') return 'me';
  if (role === 'other') return 'them';
  return unknownAs;
}

function rms(samples: Int16Array, from: number, to: number) {
  let sum = 0;
  for (let i = from; i < to; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / Math.max(1, to - from));
}

/**
 * Collects 100 ms PCM frames and cuts them into utterances at pauses,
 * so each Whisper request is a natural chunk of speech.
 */
export class AudioChunker {
  private frames: { pcm: Int16Array; role: Role; voiced: boolean }[] = [];
  private trailingSilentMs = 0;
  talkMs = { me: 0, them: 0 };

  constructor(private unknownAs: 'me' | 'them' = config.micUnknownAs) {}

  /** Push raw PCM bytes. Returns utterances that are ready to transcribe. */
  push(bytes: Buffer, role: Role): Utterance[] {
    const ready: Utterance[] = [];
    const samples = new Int16Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + (bytes.byteLength & ~1)));
    for (let off = 0; off < samples.length; off += FRAME_SAMPLES) {
      const frame = samples.slice(off, Math.min(off + FRAME_SAMPLES, samples.length));
      const voiced = rms(frame, 0, frame.length) > SILENCE_RMS;
      const ms = (frame.length / SAMPLE_RATE) * 1000;
      if (voiced) {
        this.talkMs[roleToSpeaker(role, this.unknownAs) === 'me' ? 'me' : 'them'] += ms;
        this.trailingSilentMs = 0;
      } else {
        this.trailingSilentMs += ms;
      }
      this.frames.push({ pcm: frame, role, voiced });
      const u = this.maybeFlush();
      if (u) ready.push(u);
    }
    return ready;
  }

  private totalMs() {
    return this.frames.reduce((a, f) => a + (f.pcm.length / SAMPLE_RATE) * 1000, 0);
  }

  private voicedMs() {
    return this.frames.filter((f) => f.voiced).reduce((a, f) => a + (f.pcm.length / SAMPLE_RATE) * 1000, 0);
  }

  private maybeFlush(): Utterance | null {
    const total = this.totalMs();
    const voiced = this.voicedMs();
    if (voiced === 0 && total > 1500) {
      this.frames = []; // pure silence, drop it
      return null;
    }
    const pauseCut = voiced >= MIN_SPEECH_MS && this.trailingSilentMs >= TRAILING_SILENCE_MS;
    if (!pauseCut && total < MAX_WINDOW_MS) return null;
    return this.flush();
  }

  flush(): Utterance | null {
    const frames = this.frames;
    this.frames = [];
    this.trailingSilentMs = 0;
    const voicedFrames = frames.filter((f) => f.voiced);
    if (voicedFrames.length * 100 < MIN_SPEECH_MS) return null;
    const counts: Record<Role, number> = { self: 0, other: 0, unknown: 0 };
    for (const f of voicedFrames) counts[f.role]++;
    const role = (Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0]) as Role;
    const len = frames.reduce((a, f) => a + f.pcm.length, 0);
    const pcm = new Int16Array(len);
    let o = 0;
    for (const f of frames) {
      pcm.set(f.pcm, o);
      o += f.pcm.length;
    }
    return { pcm, speaker: roleToSpeaker(role, this.unknownAs) };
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

// Whisper sometimes "hears" these in near-silence.
const HALLUCINATIONS = [
  /^thank(s| you)( for watching)?[.!]?$/i,
  /^(you|bye|okay)[.!]?$/i,
  /subtitles? by/i,
  /^\W*$/,
];

export async function transcribe(pcm: Int16Array): Promise<string> {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(toWav(pcm))],{ type: 'audio/wav' }), 'chunk.wav');
  form.append('model', config.sttModel);
  form.append('language', 'en');
  form.append('response_format', 'json');
  form.append('temperature', '0');
  const res = await fetch(`${config.sttBaseUrl}/audio/transcriptions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${config.sttKey}` },
    body: form,
  });
  if (!res.ok) throw new Error(`STT ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = (await res.json()) as { text?: string };
  const text = (data.text || '').trim();
  if (HALLUCINATIONS.some((r) => r.test(text))) return '';
  return text;
}
