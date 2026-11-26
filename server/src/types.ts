export type Speaker = 'me' | 'them' | '?';

export interface PitchPoint { id: string; text: string; must: boolean }
export interface Objection { id: string; trigger: string; response: string }
export interface Faq { id: string; q: string; a: string }
export interface Note { id: string; text: string }

export interface Meeting {
  id: string;
  title: string;
  who: string;
  goal: string;
  durationMin: number;
  points: PitchPoint[];
  objections: Objection[];
  faq: Faq[];
  notes: Note[];
  createdAt: number;
}

export type CueType = 'objection' | 'answer' | 'note' | 'missed' | 'pace';

export interface Cue {
  id: string;
  type: CueType;
  text: string;
  ref?: string;
  t: number;
}

export interface Line { t: number; speaker: Speaker; text: string }

export interface FollowUp {
  summary: string[];
  nextSteps: string[];
  email: { subject: string; body: string };
  crm: { stage: string; sentiment: string; notes: string };
  notesCovered: string[];
  notesMissed: string[];
  approved: boolean;
  generatedBy: 'claude' | 'demo';
}

export interface Session {
  id: string;
  meetingId: string;
  status: 'live' | 'ending' | 'done';
  startedAt: number;
  endedAt?: number;
  transcript: Line[];
  coveredPointIds: string[];
  surfacedNoteIds: string[];
  cueHistory: Cue[];
  activeCue: Cue | null;
  flags: { t: number; text: string }[];
  talkMs: { me: number; them: number };
  followup?: FollowUp;
  error?: string;
}
