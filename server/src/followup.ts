import { askClaudeJson } from './claude.js';
import { config, hasClaude } from './config.js';
import { overlap } from './match.js';
import { aimsOf } from './aims.js';
import { replyViolations } from './reply.js';
import type { AimResult, CallReport, FollowUp, Line, Meeting, Session } from './types.js';

interface ClaudeFollowUp {
  aims?: { aim: number; achieved: boolean; evidence: string }[];
  summary: string[];
  next_steps: string[];
  email: { subject: string; body: string };
  crm: { stage: string; sentiment: string; notes: string };
}

const SYSTEM = `You write the after-call package for a sales call or pitch.
Return ONLY a JSON object:
{"aims": [{"aim": number, "achieved": true|false, "evidence": "..."}], "summary": [3 short lines], "next_steps": [1-4 short actions with owner], "email": {"subject": "...", "body": "..."}, "crm": {"stage": "...", "sentiment": "positive|neutral|negative", "notes": "..."}}

Rules:
- aims: one entry per AIM. achieved = the client clearly agreed or committed to it, or (for an aim to learn something) the client actually told the user. evidence = under 15 words from the transcript showing it, or what was missing.
- summary lines: max 8 words each, so they fit on smart glasses.
- email: from the user to the other side. Simple English, warm, short (under 120 words), no em dashes, not salesy. Thank them, recap what matters to them, confirm next steps. Sign off with just the user's first name placeholder [Name].
- The email may only state things that were actually said in the TRANSCRIPT, by either side. Facts listed under NEVER SAID IN THE CALL must not appear in the email in any wording, even if they would help. If one is worth sending later, put it in next_steps (e.g. "Send them: <fact>").
- No promises in the email: never commit the user to sending, sharing, covering or following up on anything, or to a date, unless the USER said it in the transcript. A client asking for something is not the user agreeing: acknowledge it instead ("You asked for the cohort data."). Client requests go in next_steps.
- Don't invent numbers, plans or promises anywhere.`;

// ---------- what was actually said ----------

/** Playbook facts (pitch points, counters, FAQ answers) the user never said in the call. */
export function unsaidFacts(m: Meeting, s: Session): string[] {
  const said = s.transcript.filter((l) => l.speaker === 'me').map((l) => l.text).join(' ');
  const facts = [...m.points.map((p) => p.text), ...m.objections.map((o) => o.response), ...m.faq.map((f) => f.a)];
  return [...new Set(facts)].filter((f) => overlap(f, said) < 0.5);
}

/**
 * What's wrong with a follow-up email: it mentions playbook facts never said in the call, or
 * promises something (a deliverable, follow-up or date) the user never said themselves.
 */
export function emailProblems(m: Meeting, s: Session, body: string, unsaid = unsaidFacts(m, s)): string[] {
  const userSaid = s.transcript.filter((l) => l.speaker === 'me').map((l) => l.text).join('\n');
  const kb = [...aimsOf(m), ...m.points.map((p) => p.text), ...m.objections.map((o) => o.response), ...m.faq.map((f) => f.a)].join('\n');
  const promises = replyViolations(body, { knowledge: `${kb}\n${userSaid}`, call: s.transcript.map((l) => l.text).join('\n') })
    .filter((v) => !v.startsWith('number'))
    .map((v) => `${v} (the user never said this)`);
  return [...emailMentionsUnsaid(body, unsaid).map((f) => `mentions something never said in the call: ${f}`), ...promises];
}

/** Unsaid facts the email still mentions (most of the fact's keywords show up in it). */
export function emailMentionsUnsaid(body: string, unsaid: string[]): string[] {
  return unsaid.filter((f) => overlap(f, body) >= 0.6);
}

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
    // Live tracking; replaced by the after-call judgment when Claude writes the follow-up.
    aims: aimsOf(m).map((aim, i) => ({
      aim,
      achieved: (s.aimsMet || []).includes(i),
      evidence: (s.aimsMet || []).includes(i)
        ? 'Looked achieved during the call'
        : (s.aimsDeclined || []).includes(i)
          ? 'Declined or put off during the call'
          : '',
    })),
  };
}

/** Claude's after-call verdict on each aim, falling back to the live tracking. */
function judgeAims(m: Meeting, live: AimResult[], verdicts: ClaudeFollowUp['aims']): AimResult[] {
  return aimsOf(m).map((aim, i) => {
    const v = (verdicts || []).find((x) => Number(x.aim) === i + 1);
    return v ? { aim, achieved: Boolean(v.achieved), evidence: String(v.evidence || '').slice(0, 200) } : live[i];
  });
}

export async function generateFollowUp(m: Meeting, s: Session): Promise<FollowUp> {
  const notesCovered = m.notes.filter((n) => s.surfacedNoteIds.includes(n.id)).map((n) => n.text);
  const notesMissed = m.notes.filter((n) => !s.surfacedNoteIds.includes(n.id)).map((n) => n.text);
  const report = buildReport(m, s);

  if (!hasClaude() || s.transcript.length === 0) return demoFollowUp(m, s, notesCovered, notesMissed, report);

  const transcript = s.transcript.map((l) => `${l.speaker}: ${l.text}`).join('\n').slice(-12000);
  const unsaid = unsaidFacts(m, s);
  const user = `MEETING: ${m.title}
WITH: ${m.who}
AIMS (what the user wanted from the call):
${aimsOf(m).map((a, i) => `${i + 1}. ${a}`).join('\n') || '(none given)'}
PITCH POINTS COVERED: ${report.pointsCovered.join('; ') || 'none'}
PITCH POINTS MISSED: ${report.pointsMissed.join('; ') || 'none'}
OBJECTIONS HANDLED: ${report.objectionsHandled.join('; ') || 'none'}
USER'S SHARE OF TALKING: ${report.talkMePct === null ? 'unknown' : report.talkMePct + '%'}
PRE-CALL NOTES BROUGHT UP: ${notesCovered.join('; ') || 'none'}
PRE-CALL NOTES NOT BROUGHT UP: ${notesMissed.join('; ') || 'none'}
MOMENTS THE USER FLAGGED: ${s.flags.map((f) => f.text).join(' | ') || 'none'}

NEVER SAID IN THE CALL (keep out of the email; next_steps only):
${unsaid.map((f) => `- ${f}`).join('\n') || '(none)'}

TRANSCRIPT:
${transcript}`;

  const ask = (extra = '') =>
    askClaudeJson<ClaudeFollowUp>({
      model: config.followupModel,
      system: SYSTEM,
      user: user + extra,
      maxTokens: 16000, // thinking counts toward this, so leave room
      timeoutMs: 60000,
      effort: 'medium',
    });
  let r = await ask();
  const problems = emailProblems(m, s, r.email?.body || '', unsaid);
  if (problems.length) {
    // One rewrite with the problems named; the email must only recap the call and promise nothing.
    console.log('[closer] follow-up email rewritten:', problems.join(' | '));
    r = await ask(`\n\nYOUR LAST EMAIL HAD THESE PROBLEMS. Fix them (client requests and unsaid facts can go in next_steps):\n${problems.map((f) => `- ${f}`).join('\n')}`);
    const still = emailProblems(m, s, r.email?.body || '', unsaid);
    if (still.length) console.log('[closer] follow-up email still has problems after the rewrite:', still.join(' | '));
  }
  return {
    summary: (r.summary || []).slice(0, 3),
    nextSteps: (r.next_steps || []).slice(0, 4),
    email: r.email || { subject: `Following up: ${m.title}`, body: '' },
    crm: r.crm || { stage: 'Follow-up', sentiment: 'neutral', notes: '' },
    notesCovered,
    notesMissed,
    report: { ...report, aims: judgeAims(m, report.aims || [], r.aims) },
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
      `Aims met: ${(report.aims || []).filter((a) => a.achieved).length} of ${(report.aims || []).length}`,
    ],
    nextSteps: [`Send follow-up to ${m.who}`, ...(missed[0] ? [`Cover: ${missed[0].text}`] : [])],
    email: {
      subject: `Great speaking today: ${m.title}`,
      body: `Hi ${name},\n\nThanks for your time today. Quick recap of what we went through:\n${covered
        .map((p) => `- ${p.text}`)
        .join('\n') || '- (points from our call)'}\n\nAs a next step: ${(aimsOf(m)[0] || 'a follow-up call').toLowerCase()}. Does later this week work for you?\n\nBest,\n[Name]`,
    },
    crm: { stage: 'Follow-up', sentiment: 'neutral', notes: `Flags: ${s.flags.length}. Notes missed: ${notesMissed.length}` },
    notesCovered,
    notesMissed,
    report,
    approved: false,
    generatedBy: 'demo',
  };
}
