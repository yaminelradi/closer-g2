import express, { type Request, type Response } from 'express';
import cors from 'cors';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, hasClaude, hasStt } from './config.js';
import { addLine, botVoice, endSession, flagMoment, glance, ingestAudio, setPractice, startSession } from './engine.js';
import { loadDb, meetings, newId, save, sessions } from './store.js';
import { aimsOf } from './aims.js';
import type { Meeting, Speaker } from './types.js';

loadDb();

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));
app.use(express.static(join(dirname(fileURLToPath(import.meta.url)), '..', 'public')));

const sessionOr404 = (req: Request, res: Response) => {
  const s = sessions.get(String(req.params.id));
  if (!s) res.status(404).json({ error: 'session not found' });
  return s;
};

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, claude: hasClaude(), stt: hasStt(), demoMode: !hasClaude(), micUnknownAs: config.micUnknownAs });
});

// ---------- meetings (prep page) ----------

app.get('/api/meetings', (_req, res) => res.json(meetings.all()));

app.get('/api/meetings/:id', (req, res) => {
  const m = meetings.get(req.params.id);
  if (!m) return res.status(404).json({ error: 'meeting not found' });
  res.json(m);
});

function cleanMeeting(body: Partial<Meeting>, existing?: Meeting): Meeting {
  const str = (v: unknown, max: number) => String(v ?? '').trim().slice(0, max);
  const list = <T>(v: unknown) => (Array.isArray(v) ? (v as T[]) : []);
  return {
    id: existing?.id || newId('m'),
    createdAt: existing?.createdAt || Date.now(),
    title: str(body.title, 80) || 'Untitled meeting',
    who: str(body.who, 80),
    ...(() => {
      // Up to 3 aims; older clients send just "goal".
      const aims = (Array.isArray(body.aims) ? body.aims : [body.goal])
        .map((a) => str(a, 160))
        .filter(Boolean)
        .slice(0, 3);
      return { aims, goal: aims[0] || '' };
    })(),
    durationMin: Math.min(180, Math.max(1, Number(body.durationMin) || 15)),
    points: list<Meeting['points'][number]>(body.points)
      .filter((p) => p?.text)
      .map((p, i) => ({ id: `p${i + 1}`, text: str(p.text, 120), must: Boolean(p.must) })),
    objections: list<Meeting['objections'][number]>(body.objections)
      .filter((o) => o?.trigger && o?.response)
      .map((o, i) => ({ id: `o${i + 1}`, trigger: str(o.trigger, 120), response: str(o.response, 120) })),
    faq: list<Meeting['faq'][number]>(body.faq)
      .filter((f) => f?.q && f?.a)
      .map((f, i) => ({ id: `f${i + 1}`, q: str(f.q, 160), a: str(f.a, 160) })),
    notes: list<Meeting['notes'][number]>(body.notes)
      .filter((n) => n?.text)
      .map((n, i) => ({ id: `n${i + 1}`, text: str(n.text, 120) })),
  };
}

app.post('/api/meetings', (req, res) => res.json(meetings.upsert(cleanMeeting(req.body))));

app.put('/api/meetings/:id', (req, res) => {
  const existing = meetings.get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'meeting not found' });
  res.json(meetings.upsert(cleanMeeting(req.body, existing)));
});

app.delete('/api/meetings/:id', (req, res) => {
  meetings.remove(req.params.id);
  res.json({ ok: true });
});

// The glasses show a short brief before starting.
app.get('/api/meetings/:id/brief', (req, res) => {
  const m = meetings.get(req.params.id);
  if (!m) return res.status(404).json({ error: 'meeting not found' });
  res.json({
    id: m.id,
    title: m.title,
    who: m.who,
    goal: m.goal,
    aims: aimsOf(m),
    durationMin: m.durationMin,
    mustSay: m.points.filter((p) => p.must).map((p) => p.text).slice(0, 3),
    notes: m.notes.length,
  });
});

app.post('/api/meetings/:id/start', (req, res) => {
  const m = meetings.get(req.params.id);
  if (!m) return res.status(404).json({ error: 'meeting not found' });
  const s = startSession(m);
  res.json(glance(s));
});

// ---------- sessions ----------

app.get('/api/live', (_req, res) => {
  const s = sessions.live();
  res.json(s ? { ...s, meeting: meetings.get(s.meetingId) } : null);
});

app.get('/api/sessions', (_req, res) => {
  res.json(
    sessions.all().map((s) => ({
      id: s.id,
      meetingId: s.meetingId,
      title: meetings.get(s.meetingId)?.title || '(deleted meeting)',
      status: s.status,
      startedAt: s.startedAt,
      endedAt: s.endedAt,
      approved: s.followup?.approved || false,
    })),
  );
});

app.get('/api/sessions/:id', (req, res) => {
  const s = sessionOr404(req, res);
  if (s) res.json({ ...s, meeting: meetings.get(s.meetingId) });
});

app.get('/api/sessions/:id/glance', (req, res) => {
  const s = sessionOr404(req, res);
  if (s) res.json(glance(s));
});

// Raw PCM from the glasses mic: 16 kHz s16le mono. ?role=self|other|unknown
app.post('/api/sessions/:id/audio', express.raw({ type: '*/*', limit: '2mb' }), (req, res) => {
  const s = sessionOr404(req, res);
  if (!s) return;
  if (config.micOff) return res.json({ ok: true, ignored: 'MIC_OFF' });
  const role = String(req.query.role || 'unknown');
  ingestAudio(s, req.body as Buffer, role === 'self' || role === 'other' ? role : 'unknown');
  res.json({ ok: true });
});

// Typed lines: for demo mode, testing, or a phone-side transcript.
app.post('/api/sessions/:id/say', (req, res) => {
  const s = sessionOr404(req, res);
  if (!s) return;
  const speaker: Speaker = ['me', 'them', '?'].includes(req.body?.speaker) ? req.body.speaker : '?';
  addLine(s, speaker, String(req.body?.text || '').slice(0, 1000));
  res.json(glance(s));
});

// Practice mode: Claude plays the client. { on: boolean, persona?: string }
app.post('/api/sessions/:id/practice', (req, res) => {
  const s = sessionOr404(req, res);
  if (!s) return;
  setPractice(s, Boolean(req.body?.on), typeof req.body?.persona === 'string' ? req.body.persona : undefined);
  res.json({ practice: s.practice });
});

// A prep page is speaking a practice client line: { speaking: boolean, voiceId }. The mic ignores it.
app.post('/api/sessions/:id/bot-voice', (req, res) => {
  const s = sessionOr404(req, res);
  if (!s) return;
  botVoice(s, Boolean(req.body?.speaking), String(req.body?.voiceId || 'page').slice(0, 64));
  res.json({ ok: true });
});

app.post('/api/sessions/:id/flag', (req, res) => {
  const s = sessionOr404(req, res);
  if (!s) return;
  flagMoment(s);
  res.json(glance(s));
});

app.post('/api/sessions/:id/end', (req, res) => {
  const s = sessionOr404(req, res);
  if (!s) return;
  void endSession(s); // the glasses poll /glance until status is "done"
  res.json(glance(s));
});

app.post('/api/sessions/:id/approve', (req, res) => {
  const s = sessionOr404(req, res);
  if (!s) return;
  if (s.followup) s.followup.approved = true;
  save();
  res.json(glance(s));
});

app.listen(config.port, '0.0.0.0', () => {
  console.log(`\n  Closer server on http://localhost:${config.port}`);
  console.log(`  Prep page:   http://localhost:${config.port}/`);
  console.log(`  Claude: ${hasClaude() ? 'on' : 'off (demo mode: playbook replies)'}`);
  console.log(`  Speech-to-text: ${hasStt() ? 'on' : 'off (type lines on the prep page)'}`);
  console.log(`  Mic with unknown speaker counts as: ${config.micUnknownAs}${config.micOff ? ' (MIC_OFF: all mic audio ignored)' : ''}\n`);
});
