import { api, SERVER, type Brief, type Glance, type MeetingItem } from './api';
import { EvenDisplay, WebPreviewDisplay, type Display, type Input, type MicRole, type Screen } from './display';

type State =
  | { name: 'loading' }
  | { name: 'offline' }
  | { name: 'pick'; items: MeetingItem[] }
  | { name: 'brief'; brief: Brief }
  | { name: 'live'; sessionId: string; confirmEnd: boolean }
  | { name: 'ending'; sessionId: string }
  | { name: 'after'; g: Glance };

let display: Display;
let state: State = { name: 'loading' };
let lastGlance: Glance | null = null;
let flash: { text: string; until: number } | null = null;
let pollTimer: number | undefined;
let polling = false;

const statusEl = document.getElementById('status')!;
document.getElementById('prep-url')!.textContent = `${SERVER}/`;

// ---------- formatting ----------

const mmss = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.max(0, sec) % 60).padStart(2, '0')}`;
// Clip to n chars at a word boundary; only hard-cut if a single word is longer than the line.
const short = (s: string, n: number) => {
  if (s.length <= n) return s;
  const cut = s.slice(0, n - 3);
  const space = cut.lastIndexOf(' ');
  const clipped = space > 0 ? cut.slice(0, space) : cut;
  return clipped.replace(/[\s,;:.\-–—]+$/, '') + '...';
};

const CUE_LABEL: Record<NonNullable<Glance['cue']>['type'], string> = {
  objection: 'OBJECTION',
  answer: 'ANSWER',
  note: 'YOUR NOTE',
  missed: 'REMINDER',
  pace: 'PACE',
};

function liveHeader(g: Glance) {
  const parts = [`${mmss(g.elapsedSec)} / ${mmss(g.durationSec)}`, `PTS ${g.pointsDone}/${g.pointsTotal}`];
  if (g.talkMePct !== null) parts.push(`YOU ${g.talkMePct}%`);
  if (g.notesLeft > 0) parts.push(`NOTES ${g.notesLeft}`);
  if (g.flags > 0) parts.push(`FLAGS ${g.flags}`);
  return parts.join('   ');
}

function screenFor(s: State): Screen {
  switch (s.name) {
    case 'loading':
      return { header: 'CLOSER', body: 'Loading your meetings...', footer: '' };
    case 'offline':
      return {
        header: 'CLOSER',
        body: `Can't reach the Closer server.\n${SERVER}\n\nClick to retry.`,
        footer: 'Is "npm run server" running?',
      };
    case 'pick':
      return s.items.length
        ? {
            header: 'CLOSER   |   pick a meeting',
            list: s.items.map((m) => `${short(m.title, 40)}  (${m.durationMin}m)`),
            footer: 'Click: open   |   Scroll: move',
          }
        : { header: 'CLOSER', body: `No meetings yet.\nAdd one at ${SERVER}/\n\nClick to refresh.`, footer: '' };
    case 'brief': {
      const b = s.brief;
      const lines = [short(b.title, 48), `With: ${short(b.who, 40)}`, `Goal: ${short(b.goal, 44)}`];
      if (b.mustSay.length) lines.push('Must say:', ...b.mustSay.map((p) => `- ${short(p, 46)}`));
      const notes = b.notes ? `   |   ${b.notes} note${b.notes > 1 ? 's' : ''} ready` : '';
      return { header: `BRIEF   |   ${b.durationMin} min${notes}`, body: lines.join('\n'), footer: 'Click: start call   |   Double: back' };
    }
    case 'live': {
      const g = lastGlance;
      if (!g) return { header: 'LIVE', body: 'Listening...', footer: '' };
      if (s.confirmEnd) {
        return { header: liveHeader(g), body: 'End the call?\n\nClick: yes, write my follow-up\nDouble: keep going', footer: '' };
      }
      const body = g.cue
        ? `${CUE_LABEL[g.cue.type]}\n${g.cue.text}`
        : `NEXT POINT\n${g.nextPoint || 'All points covered. Go for the ask.'}`;
      const footer =
        flash && flash.until > Date.now()
          ? flash.text
          : g.lastHeard
            ? `> ${short(g.lastHeard, 52)}`
            : 'Tap: flag   |   Swipe: clear cue   |   Double: end';
      return { header: liveHeader(g), body, footer };
    }
    case 'ending':
      return { header: 'CALL ENDED', body: 'Writing your summary\nand follow-up email...', footer: '' };
    case 'after': {
      const g = s.g;
      const f = g.followup;
      const body = f
        ? [...f.summary.map((l) => `- ${short(l, 48)}`), '', f.nextSteps[0] ? `Next: ${short(f.nextSteps[0], 46)}` : ''].join('\n')
        : `Couldn't write the follow-up.\n${short(g.error || '', 80)}`;
      return {
        header: `DONE   |   ${g.pointsDone}/${g.pointsTotal} points   |   ${g.flags} flags`,
        body,
        footer: f?.approved ? 'Follow-up saved. Copy it on the prep page.' : 'Click: approve follow-up   |   Double: close',
      };
    }
  }
}

async function render() {
  statusEl.textContent = `Screen: ${state.name}${display.name === 'web-preview' ? ' (browser preview)' : ''}`;
  await display.show(screenFor(state));
}

async function go(next: State) {
  state = next;
  await render();
}

// ---------- flows ----------

async function loadMeetings() {
  try {
    const items = await api.meetings();
    await go({ name: 'pick', items });
  } catch {
    await go({ name: 'offline' });
  }
}

async function openBrief(item: MeetingItem) {
  try {
    await go({ name: 'brief', brief: await api.brief(item.id) });
  } catch {
    await go({ name: 'offline' });
  }
}

async function startCall(meetingId: string) {
  const g = await api.start(meetingId);
  lastGlance = g;
  await go({ name: 'live', sessionId: g.id, confirmEnd: false });
  const micOk = await display.startMic((pcm, role) => queueAudio(g.id, pcm, role));
  if (!micOk) showFlash(display.name === 'web-preview' ? 'No mic in preview. Type lines on the prep page.' : 'Mic unavailable');
  startPolling(g.id);
}

async function endCall(sessionId: string) {
  stopPolling();
  flushAudio(sessionId);
  await display.stopMic();
  await api.end(sessionId);
  await go({ name: 'ending', sessionId });
  // Wait for the follow-up to be written.
  const wait = async () => {
    try {
      const g = await api.glance(sessionId);
      if (g.status === 'done') return go({ name: 'after', g });
    } catch {
      /* retry */
    }
    setTimeout(wait, 1500);
  };
  setTimeout(wait, 1500);
}

function showFlash(text: string, ms = 2500) {
  flash = { text, until: Date.now() + ms };
  void render();
  setTimeout(() => void render(), ms + 50);
}

// ---------- live polling ----------

function startPolling(sessionId: string) {
  stopPolling();
  pollTimer = window.setInterval(async () => {
    if (polling || state.name !== 'live') return;
    polling = true;
    try {
      lastGlance = await api.glance(sessionId);
      if (lastGlance.status !== 'live') {
        // Ended from the prep page.
        stopPolling();
        await display.stopMic();
        await go({ name: 'ending', sessionId });
        void endCallWatch(sessionId);
      } else {
        await render();
      }
    } catch {
      /* keep trying; the call goes on */
    } finally {
      polling = false;
    }
  }, 1000);
}

async function endCallWatch(sessionId: string) {
  const g = await api.glance(sessionId).catch(() => null);
  if (g?.status === 'done') return go({ name: 'after', g });
  setTimeout(() => void endCallWatch(sessionId), 1500);
}

function stopPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = undefined;
}

// ---------- audio: batch ~400 ms frames, keep order ----------

let audioBuf: Uint8Array[] = [];
let audioRole: MicRole = 'unknown';
let audioBytes = 0;
let audioChain = Promise.resolve();
const AUDIO_FLUSH_BYTES = 12800; // 400 ms at 16 kHz s16le

function queueAudio(sessionId: string, pcm: Uint8Array, role: MicRole) {
  if (role !== audioRole && audioBytes > 0) flushAudio(sessionId);
  audioRole = role;
  audioBuf.push(pcm);
  audioBytes += pcm.length;
  if (audioBytes >= AUDIO_FLUSH_BYTES) flushAudio(sessionId);
}

function flushAudio(sessionId: string) {
  if (!audioBytes) return;
  const out = new Uint8Array(audioBytes);
  let o = 0;
  for (const b of audioBuf) {
    out.set(b, o);
    o += b.length;
  }
  const role = audioRole;
  audioBuf = [];
  audioBytes = 0;
  audioChain = audioChain.then(() => api.audio(sessionId, out, role).then(() => undefined, () => undefined));
}

// ---------- input ----------

async function onInput(input: Input) {
  try {
    switch (state.name) {
      case 'offline':
      case 'loading':
        if (input.kind === 'click') await loadMeetings();
        break;
      case 'pick':
        if (input.kind === 'click') {
          const item = state.items[input.index ?? 0];
          if (item) await openBrief(item);
          else await loadMeetings();
        }
        break;
      case 'brief':
        if (input.kind === 'click') await startCall(state.brief.id);
        else if (input.kind === 'double') await loadMeetings();
        break;
      case 'live': {
        const id = state.sessionId;
        if (state.confirmEnd) {
          if (input.kind === 'click') await endCall(id);
          else if (input.kind === 'double') await go({ ...state, confirmEnd: false });
          break;
        }
        if (input.kind === 'click') {
          lastGlance = await api.flag(id);
          showFlash('Moment flagged');
        } else if (input.kind === 'up' || input.kind === 'down') {
          lastGlance = await api.dismiss(id);
          await render();
        } else if (input.kind === 'double' || input.kind === 'longPress') {
          await go({ ...state, confirmEnd: true });
        }
        break;
      }
      case 'after':
        if (input.kind === 'click' && state.g.followup && !state.g.followup.approved) {
          await go({ name: 'after', g: await api.approve(state.g.id) });
        } else if (input.kind === 'double') {
          await loadMeetings();
        }
        break;
    }
  } catch (e) {
    console.error('[closer]', e);
    showFlash("Couldn't reach the server");
  }
}

// ---------- boot ----------

async function boot() {
  display = (await EvenDisplay.connect()) ?? new WebPreviewDisplay();
  display.onInput((i) => void onInput(i));
  await render();
  await loadMeetings();
}

void boot();
