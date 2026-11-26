import { askClaudeJson } from './claude.js';
import { config, hasClaude } from './config.js';
import type { FollowUp, Meeting, Session } from './types.js';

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

export async function generateFollowUp(m: Meeting, s: Session): Promise<FollowUp> {
  const notesCovered = m.notes.filter((n) => s.surfacedNoteIds.includes(n.id)).map((n) => n.text);
  const notesMissed = m.notes.filter((n) => !s.surfacedNoteIds.includes(n.id)).map((n) => n.text);

  if (!hasClaude() || s.transcript.length === 0) return demoFollowUp(m, s, notesCovered, notesMissed);

  const transcript = s.transcript.map((l) => `${l.speaker}: ${l.text}`).join('\n').slice(-12000);
  const user = `MEETING: ${m.title}
WITH: ${m.who}
GOAL: ${m.goal}
PITCH POINTS COVERED: ${m.points.filter((p) => s.coveredPointIds.includes(p.id)).map((p) => p.text).join('; ') || 'none'}
PITCH POINTS MISSED: ${m.points.filter((p) => !s.coveredPointIds.includes(p.id)).map((p) => p.text).join('; ') || 'none'}
PRE-CALL NOTES BROUGHT UP: ${notesCovered.join('; ') || 'none'}
PRE-CALL NOTES NOT BROUGHT UP: ${notesMissed.join('; ') || 'none'}
MOMENTS THE USER FLAGGED: ${s.flags.map((f) => f.text).join(' | ') || 'none'}

TRANSCRIPT:
${transcript}`;

  const r = await askClaudeJson<ClaudeFollowUp>({
    model: config.followupModel,
    system: SYSTEM,
    user,
    maxTokens: 1000,
    timeoutMs: 45000,
  });
  return {
    summary: (r.summary || []).slice(0, 3),
    nextSteps: (r.next_steps || []).slice(0, 4),
    email: r.email || { subject: `Following up: ${m.title}`, body: '' },
    crm: r.crm || { stage: 'Follow-up', sentiment: 'neutral', notes: '' },
    notesCovered,
    notesMissed,
    approved: false,
    generatedBy: 'claude',
  };
}

function demoFollowUp(m: Meeting, s: Session, notesCovered: string[], notesMissed: string[]): FollowUp {
  const covered = m.points.filter((p) => s.coveredPointIds.includes(p.id));
  const missed = m.points.filter((p) => !s.coveredPointIds.includes(p.id));
  const objections = s.cueHistory.filter((c) => c.type === 'objection').length;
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
    approved: false,
    generatedBy: 'demo',
  };
}
