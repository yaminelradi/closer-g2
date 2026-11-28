import type { Meeting } from './types.js';

// A ready-made meeting so the app works the moment it starts.
// It's the Demo Day pitch itself: use Closer while pitching Closer.
export function demoMeeting(): Meeting {
  return {
    id: 'm_demo',
    title: 'Pitch: Closer to investors',
    who: 'TVM Ventures partner',
    goal: 'Get a follow-up call this week',
    aims: ['Get a follow-up call this week'],
    durationMin: 10,
    createdAt: Date.now(),
    points: [
      { id: 'p1', text: 'Problem: you blank mid-call and lose the deal', must: true },
      { id: 'p2', text: 'Live on G2: what they said, what to say back', must: true },
      { id: 'p3', text: 'Pre-call notes pop up when the topic comes up', must: false },
      { id: 'p4', text: 'One tap follow-up email after the call', must: true },
      { id: 'p5', text: 'Market: every sales team, Gong hit a $7B valuation', must: false },
      { id: 'p6', text: 'Ask: pilot with 10 sales teams', must: true },
    ],
    objections: [
      { id: 'o1', trigger: 'expensive|price|pricey|cost too much', response: 'Under 1 closed deal a year pays for it' },
      { id: 'o2', trigger: 'gong|already use|competitor', response: 'Gong reviews after. Closer helps during the call' },
      { id: 'o3', trigger: 'privacy|record|consent', response: 'No audio stored. Text only, deleted after follow-up' },
      { id: 'o4', trigger: 'glasses|hardware|nobody wears', response: 'Also runs on phone mic. G2 is the best version' },
    ],
    faq: [
      { id: 'f1', q: 'How fast are the cues?', a: 'About 2 to 4 seconds after they speak' },
      { id: 'f2', q: 'Who is it for?', a: 'Founders, sales reps, anyone who pitches' },
      { id: 'f3', q: 'How do you make money?', a: '$20 per seat per month' },
    ],
    notes: [
      { id: 'n1', text: 'Mention I built Prepi, live on the App Store' },
      { id: 'n2', text: 'Ask about their Q1 budget for pre-seed' },
      { id: 'n3', text: 'They invested in privacy-first tools, lean on that' },
    ],
  };
}
