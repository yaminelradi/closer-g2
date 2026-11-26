import { askClaudeJson } from './claude.js';
import { config, hasClaude } from './config.js';
import type { CallReport, FollowUp, Line, Meeting, Session } from './types.js';

interface ClaudeFollowUp {
  summary: string[];
  next_steps: string[];
  email: { subject: string; body: string };
  crm: { stage: string; sentiment: string; notes: string };
}

const SYSTEM = `You write the after-call package for a sales call or pitch.
Return ONLY a JSON object:
{"summary": [3 short lines], "next_steps": [1-4 short actions with owner], "email": {"subject": "...", "body": "..."}, "crm": {"stage": "...", "sentiment": "positive|neutral|negative", "notes": "..."}}

Rules:
- summary lines: max 8 words each, so they fit on smart glasses.
- email: from the user to the other side. Simple English, warm, short (under 120 words), no em dashes, not salesy. Thank them, recap what matters to them, confirm next steps. Sign off with just the user's first name placeholder [Name].
- Only use facts from the transcript, flags and playbook. Don't invent numbers or promises.`;

// ---------- the tracking that was kept off the lens during the call ----------

/** Share of talking done by the user: mic time if we have it, else words spoken/typed. */
function talkMePct(s: Session): number | null {
  const { me, them } = s.talkMs;
  if (me + them > 20_000) return Math.round((me / (me + them)) * 100);
  const words = (pred: (l: Line) => boolean) =>
    s.transcript.filter(pred).reduce((n, l) => n + l.text.split(/\s+/).length, 0);
  const meW = words((l) => l.speaker === 'me');
  const total = meW + words((l) => l.speaker !== 'me');
  return total >= 20 ? Math.round((meW / total) * 100) : null;
}

export function buildReport(m: Meeting, s: Session): CallReport {
  const handled = s.handledObjectionIds || [];
  return {
    pointsCovered: m.points.filter((p) => s.coveredPointIds.includes(p.id)).map((p) => p.text),
    pointsMissed: m.points.filter((p) => !s.coveredPointIds.includes(p.id)).map((p) => p.text),
    objectionsHandled: m.objections
      .filter((o) => handled.includes(o.id))
      .map((o) => `${o.trigger.split('|')[0].trim()}: ${o.response}`),
    talkMePct: talkMePct(s),
  };
}

export async function generateFollowUp(m: Meeting, s: Session): Promise<FollowUp> {
  const notesCovered = m.notes.filter((n) => s.surfacedNoteIds.includes(n.id)).map((n) => n.text);
  const notesMissed = m.notes.filter((n) => !s.surfacedNoteIds.includes(n.id)).map((n) => n.text);
  const report = buildReport(m, s);

  if (!hasClaude() || s.transcript.length === 0) return demoFollowUp(m, s, notesCovered, notesMissed, report);

  const transcript = s.transcript.map((l) => `${l.speaker}: ${l.text}`).join('\n').slice(-12000);
  const user = `MEETING: ${m.title}
WITH: ${m.who}
GOAL: ${m.goal}
PITCH POINTS COVERED: ${report.pointsCovered.join('; ') || 'none'}
PITCH POINTS MISSED: ${report.pointsMissed.join('; ') || 'none'}
OBJECTIONS HANDLED: ${report.objectionsHandled.join('; ') || 'none'}
USER'S SHARE OF TALKING: ${report.talkMePct === null ? 'unknown' : report.talkMePct + '%'}
PRE-CALL NOTES BROUGHT UP: ${notesCovered.join('; ') || 'none'}
PRE-CALL NOTES NOT BROUGHT UP: ${notesMissed.join('; ') || 'none'}
MOMENTS THE USER FLAGGED: ${s.flags.map((f) => f.text).join(' | ') || 'none'}

TRANSCRIPT:
${transcript}`;

  const r = await askClaudeJson<ClaudeFollowUp>({
    model: config.followupModel,
    system: SYSTEM,
    user,
    maxTokens: 16000, // thinking counts toward this, so leave room
    timeoutMs: 60000,
    effort: 'medium',
  });
  return {
    summary: (r.summary || []).slice(0, 3),
    nextSteps: (r.next_steps || []).slice(0, 4),
    email: r.email || { subject: `Following up: ${m.title}`, body: '' },
    crm: r.crm || { stage: 'Follow-up', sentiment: 'neutral', notes: '' },
    notesCovered,
    notesMissed,
    report,
    approved: false,
    generatedBy: 'claude',
  };
}

function demoFollowUp(m: Meeting, s: Session, notesCovered: string[], notesMissed: string[], report: CallReport): FollowUp {
  const covered = m.points.filter((p) => s.coveredPointIds.includes(p.id));
  const missed = m.points.filter((p) => !s.coveredPointIds.includes(p.id));
  const objections = report.objectionsHandled.length;
  const name = m.who.split(/[ ,]/)[0] || 'there';
  return {
    summary: [
      `Covered ${covered.length} of ${m.points.length} points`,
      `${objections} objection${objections === 1 ? '' : 's'} handled`,
      `Goal: ${m.goal}`.slice(0, 48),
    ],
    nextSteps: [`Send follow-up to ${m.who}`, ...(missed[0] ? [`Cover: ${missed[0].text}`] : [])],
    email: {
      subject: `Great speaking today: ${m.title}`,
      body: `Hi ${name},\n\nThanks for your time today. Quick recap of what we went through:\n${covered
        .map((p) => `- ${p.text}`)
        .join('\n') || '- (points from our call)'}\n\nAs a next step: ${m.goal.toLowerCase()}. Does later this week work for you?\n\nBest,\n[Name]`,
    },
    crm: { stage: 'Follow-up', sentiment: 'neutral', notes: `Flags: ${s.flags.length}. Notes missed: ${notesMissed.length}` },
    notesCovered,
    notesMissed,
    report,
    approved: false,
    generatedBy: 'demo',
  };
}
