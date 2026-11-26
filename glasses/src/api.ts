// Talks to the Closer server. On the phone the server runs on the same machine
// as the dev server, so the default is "same host, port 8787".
export const SERVER =
  (import.meta.env.VITE_SERVER_URL as string | undefined)?.replace(/\/$/, '') ||
  `${location.protocol === 'https:' ? 'https' : 'http'}://${location.hostname || 'localhost'}:8787`;

export interface MeetingItem { id: string; title: string; who: string; durationMin: number }
export interface Brief { id: string; title: string; who: string; goal: string; durationMin: number; mustSay: string[]; notes: number }
export interface Glance {
  id: string;
  status: 'live' | 'ending' | 'done';
  title: string;
  elapsedSec: number;
  durationSec: number;
  pointsDone: number;
  pointsTotal: number;
  nextPoint: string | null;
  cue: { id: string; type: 'objection' | 'answer' | 'note' | 'missed' | 'pace'; text: string } | null;
  notesLeft: number;
  talkMePct: number | null;
  lastHeard: string | null;
  flags: number;
  followup: { summary: string[]; nextSteps: string[]; approved: boolean } | null;
  error: string | null;
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${SERVER}/api${path}`, init);
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  return res.json() as Promise<T>;
}

const post = <T>(path: string) => call<T>(path, { method: 'POST' });

export const api = {
  meetings: () => call<MeetingItem[]>('/meetings'),
  brief: (id: string) => call<Brief>(`/meetings/${id}/brief`),
  start: (id: string) => post<Glance>(`/meetings/${id}/start`),
  glance: (id: string) => call<Glance>(`/sessions/${id}/glance`),
  flag: (id: string) => post<Glance>(`/sessions/${id}/flag`),
  dismiss: (id: string) => post<Glance>(`/sessions/${id}/dismiss`),
  end: (id: string) => post<Glance>(`/sessions/${id}/end`),
  approve: (id: string) => post<Glance>(`/sessions/${id}/approve`),
  audio: (id: string, pcm: Uint8Array, role: string) =>
    fetch(`${SERVER}/api/sessions/${id}/audio?role=${role}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: pcm as BodyInit,
    }),
};
