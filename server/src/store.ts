import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import type { Meeting, Session } from './types.js';
import { demoMeeting } from './seed.js';

const DATA_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'data');
const FILE = join(DATA_DIR, 'db.json');

interface Db { meetings: Meeting[]; sessions: Session[] }

let db: Db = { meetings: [], sessions: [] };
let saveTimer: NodeJS.Timeout | null = null;

export function loadDb() {
  if (existsSync(FILE)) {
    try {
      db = JSON.parse(readFileSync(FILE, 'utf8'));
    } catch {
      db = { meetings: [], sessions: [] };
    }
  }
  // A server restart can't resume a live audio stream, so close stale sessions.
  for (const s of db.sessions) if (s.status !== 'done') s.status = 'done';
  // Meetings saved before "aims" existed had a single goal.
  for (const m of db.meetings) if (!Array.isArray(m.aims)) m.aims = m.goal ? [m.goal] : [];
  if (db.meetings.length === 0) db.meetings.push(demoMeeting());
  saveNow();
}

function saveNow() {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(FILE, JSON.stringify(db, null, 2));
}

export function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveNow();
  }, 500);
}

export const newId = (prefix: string) => `${prefix}_${randomUUID().slice(0, 8)}`;

export const meetings = {
  all: () => [...db.meetings].sort((a, b) => b.createdAt - a.createdAt),
  get: (id: string) => db.meetings.find((m) => m.id === id),
  upsert(m: Meeting) {
    const i = db.meetings.findIndex((x) => x.id === m.id);
    if (i >= 0) db.meetings[i] = m;
    else db.meetings.push(m);
    save();
    return m;
  },
  remove(id: string) {
    db.meetings = db.meetings.filter((m) => m.id !== id);
    save();
  },
};

export const sessions = {
  all: () => [...db.sessions].sort((a, b) => b.startedAt - a.startedAt),
  get: (id: string) => db.sessions.find((s) => s.id === id),
  live: () => db.sessions.find((s) => s.status === 'live' || s.status === 'ending'),
  add(s: Session) {
    db.sessions.push(s);
    save();
    return s;
  },
};
