export type Speaker = 'me' | 'them' | '?';

export interface PitchPoint { id: string; text: string; must: boolean }
export interface Objection { id: string; trigger: string; response: string }
export interface Faq { id: string; q: string; a: string }
export interface Note { id: string; text: string }

export interface Meeting {
  id: string;
  title: string;
  who: string;
  /** What the user wants from the call, in order (1 to 3). */
  aims: string[];
  /** First aim, kept for older code and data. */
  goal: string;
  durationMin: number;
  points: PitchPoint[];
  objections: Objection[];
  faq: Faq[];
  notes: Note[];
  createdAt: number;
}

/** Where a suggested reply came from, in priority order. */
export type ReplySource = 'objection' | 'faq' | 'note' | 'goal' | 'claude' | 'fallback';

/** The one thing the lens tells the user to say back. */
export interface Reply {
  id: string;
  source: ReplySource;
  text: string;
  ref?: string; // objection / faq / note id
  lineIndex: number; // transcript index of the client line it answers
  t: number;
}

/** Everything tracked in the background, shown only after the call. */
export interface AimResult {
  aim: string;
  achieved: boolean;
  evidence: string;
}

export interface CallReport {
  pointsCovered: string[];
  pointsMissed: string[];
  objectionsHandled: string[];
  talkMePct: number | null;
  /** Each aim and whether the call achieved it. */
  aims?: AimResult[];
}

export interface Line {
  t: number;
  speaker: Speaker;
  text: string;
  /** Written by the practice-mode client, not spoken by a person. */
  bot?: boolean;
}

export interface FollowUp {
  summary: string[];
  nextSteps: string[];
  email: { subject: string; body: string };
  crm: { stage: string; sentiment: string; notes: string };
  notesCovered: string[];
  notesMissed: string[];
  report: CallReport;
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
  coveredPointIds: string[]; // pitch points the user has made
  surfacedNoteIds: string[]; // pre-call notes the user has brought up
  handledObjectionIds: string[];
  /** Indexes into the meeting's aims that look achieved so far (tracked live, judged again after). */
  aimsMet?: number[];
  /** Aims the client refused or put off ("too early for a ticket"): SAY stops asking and moves on. */
  aimsDeclined?: number[];
  replyHistory: Reply[];
  reply: Reply | null; // null until the client speaks, or while Claude writes one
  flags: { t: number; text: string }[];
  talkMs: { me: number; them: number };
  followup?: FollowUp;
  error?: string;
  /** Practice mode: Claude plays the client. */
  practice?: { on: boolean; persona: string };
}
