// Practice mode: Claude plays the client so a call flows without anyone typing.
// The pure parts (when to speak, which stage, the prompt) are here so the self-test can check them.
import type { Line, Meeting } from './types.js';

export const DEFAULT_PERSONA = 'skeptical VC from TVM Ventures';
export const OPENING_AFTER_MS = 3000; // after the 2 s noise calibration
export const QUIET_BEFORE_REPLY_MS = 1500; // the user has stopped talking
export const MUTE_TAIL_MS = 500; // keep ignoring the mic this long after the voice ends
export const WRAP_UP_AT = 7; // the 7th client line (after ~6 exchanges) asks about next steps
export const MAX_CLIENT_LINES = 8; // ...and the 8th closes the meeting

export type Stage = 'opening' | 'normal' | 'wrap-up' | 'closing';

export interface PracticeState {
  on: boolean;
  live: boolean;
  busy: boolean; // a client line is being written
  sttPending: number; // the user's last words are still being transcribed
  inSpeech: boolean; // the user is talking right now
  now: number;
  startedAt: number;
  muteUntil: number; // the client's voice is still playing
  transcript: Pick<Line, 'speaker' | 'bot'>[];
  lastActivityAt: number; // last voiced mic audio or "me" line
}

/** Number of lines the practice client has said so far. */
export const clientLines = (t: Pick<Line, 'speaker' | 'bot'>[]) => t.filter((l) => l.bot).length;

/** Should the practice client speak now, and at which stage? null = wait. */
export function practiceDue(p: PracticeState): Stage | null {
  if (!p.on || !p.live || p.busy || p.sttPending > 0 || p.inSpeech || p.now < p.muteUntil) return null;
  const said = clientLines(p.transcript);
  if (said >= MAX_CLIENT_LINES) return null;
  if (!p.transcript.length) return p.now - p.startedAt >= OPENING_AFTER_MS ? 'opening' : null;
  if (p.transcript[p.transcript.length - 1].speaker !== 'me') return null; // waiting for the user's answer
  if (p.now - p.lastActivityAt < QUIET_BEFORE_REPLY_MS) return null;
  if (said === 0) return 'opening';
  if (said + 1 === WRAP_UP_AT) return 'wrap-up';
  if (said + 1 >= MAX_CLIENT_LINES) return 'closing';
  return 'normal';
}

/** How long to mute the mic for a line before the browser reports it's speaking (~150 wpm + slack). */
export function estimatedSpeechMs(text: string): number {
  return text.split(/\s+/).length * 400 + 1500;
}

export const PRACTICE_SYSTEM = `You play the CLIENT in a practice sales call or pitch, so the user can rehearse. You are NOT the user's assistant. Stay in character.

Return ONLY a JSON object: {"line": "..."}

How to play it:
- Sound like a real person talking: spoken style, 1 or 2 short sentences, under 35 words. No stage directions, no quotes, no names in front.
- React to what the user JUST said: question a specific claim, ask for proof or numbers, ask how something works, or say what you're not convinced by.
- Push back for real. Don't get convinced easily, don't praise.
- Mix in objections the user did NOT prepare for (their prepared list is below), as well as some they did.
- Never repeat a question you already asked.
- Never coach the user or mention that this is practice.

Stages:
- opening: greet briefly and ask them to explain what they do, or open with a pointed first question.
- normal: one follow-up, challenge or new objection.
- wrap-up: wind down naturally (time is short) and ask about next steps / what they want from you.
- closing: respond to their ask in one sentence (agree, hedge or decline, in character) and end the meeting.`;

export function buildPracticePrompt(m: Meeting, persona: string, transcript: Line[], stage: Stage): string {
  const talk = transcript
    .slice(-16)
    .map((l) => `${l.speaker === 'me' ? 'USER' : 'YOU (client)'}: ${l.text}`)
    .join('\n');
  return `YOUR CHARACTER: ${persona || DEFAULT_PERSONA}
THE MEETING: ${m.title} (you are: ${m.who || 'the client'})
WHAT THE USER WANTS FROM YOU (don't say it, just react realistically): ${m.goal || 'unknown'}

OBJECTIONS THE USER PREPARED FOR (use some, but mostly find others):
${m.objections.map((o) => `- ${o.trigger.split('|').join(' / ')}`).join('\n') || '(none)'}

STAGE: ${stage} (client line ${clientLines(transcript) + 1} of about ${MAX_CLIENT_LINES})

CONVERSATION SO FAR:
${talk || '(the meeting is just starting)'}

Write YOUR next line.`;
}

/** Without Claude: a short scripted client built from the playbook, so practice still works in demo mode. */
export function scriptedLine(m: Meeting, transcript: Line[], stage: Stage): string {
  if (stage === 'opening') return 'Thanks for coming in. So what are you building, and who is it for?';
  if (stage === 'wrap-up') return "We're nearly out of time. What are the next steps you have in mind?";
  if (stage === 'closing') return "Okay. Send me something in writing and we'll see. Thanks for your time.";
  const asked = new Set(transcript.filter((l) => l.bot).map((l) => l.text));
  const pool = [
    ...m.faq.map((f) => f.q),
    ...m.objections.map((o) => `Honestly, my worry is ${o.trigger.split('|')[0].trim()}. Convince me.`),
    'How is this different from what teams already use?',
    'What proof do you have that this works?',
  ];
  return pool.find((q) => !asked.has(q)) ?? 'What else should I know?';
}
