# Closer

**A live wingman for pitches and sales calls, on Even Realities G2.**

Built for the Heads Up hackathon (Even Realities × TVM Ventures × Daos Hub), track **AI Assistants & Work**.

## The problem

Meeting-prep tools help you *before* a call. The moment you actually lose deals is *during* the call: you blank on a point, fumble an objection, or forget the one thing you meant to bring up. You can't look at your phone or your notes in the middle of a pitch.

## What Closer does

**Before the call:** on the prep page you set what you want from the call (up to 3 aims, like "Book a partner meeting next week", "Get them to commit to a $250K ticket", "Learn their decision process"), and write your pitch points (mark the must-say ones), your counters to likely objections, answers to likely questions, and personal notes like "mention our Dubai client" or "ask about their Q1 budget". On the glasses you pick the meeting and read a 10-second brief.

**During the call** Closer listens through the G2 mic, and the lens shows only two things:

```
2:13
THEM: Honestly this sounds expensive for a team our size

SAY: Under 1 closed deal a year pays for it
                                  Tap: flag   |   Double: end
```

- **THEM:** the last thing the client said.
- **SAY:** one short reply (12 words max), written for that line. It stays up until the client says something new.

Every time the client speaks, Closer picks the reply in this order:

1. **Objection:** they push back ("too expensive", "we already use Gong"), so it shows your counter.
2. **FAQ:** they ask a question you prepared for, so it shows your answer.
3. **Note:** the client is on the topic of one of your pre-call notes, so the note gets worked into the reply. Claude decides whether a note really fits, so a shared word isn't enough.
4. **Claude:** otherwise Claude writes a short, natural reply based on your goal and pitch points.

When the client asks about next steps or wraps up, SAY asks for your meeting goal (for example "Can we get a follow-up call this week?").

SAY is written the way a good closer talks: it answers what they actually asked in their terms (what they get, not what the product does), using only your knowledge base (pitch points, objections, FAQ, notes) with one fact as proof, then moves the conversation toward your next aim not reached yet. If the client turns an aim down ("too early for a ticket"), SAY drops it and moves on to the next one instead of asking again. It never commits you to anything: no deadlines, deliverables, discounts or follow-ups that aren't in your knowledge base. If the answer isn't there, it gives an honest bridge ("Don't have that split on hand, but growth is 18% a month") and pivots to what you do know. Objections get acknowledge, reframe, one fact. Up to 14 words, two lines on the lens.

Objection counters and FAQ answers show instantly as a placeholder; Claude's closer version for the same line replaces them a moment later. SAY only uses facts from your playbook and the call; a reply with a number that appears in neither is thrown away. In demo mode (no Claude key) the playbook is matched by keywords, notes included, and anything else shows "Keep going".

Before the client says anything, the lens shows "Listening...".

In the background Closer still tracks which pitch points you made, which notes you brought up, which objections came up, and how much of the talking you did. None of it shows up on the lens.

**After the call:** the lens shows a 3-line summary. One click approves the follow-up email. The prep page has the full report: pitch points covered and missed, notes brought up and missed, objections handled, your share of the talking, flagged moments, next steps, deal notes and the email, plus which of your aims the call achieved, with the evidence. The email only recaps what was actually said in the call; playbook facts that never came up go into next steps instead.

**Practice mode:** rehearse without a partner. Turn on "Practice mode" in the live view of the prep page and Claude plays the client (default persona: a skeptical VC from TVM Ventures). It opens about 3 s into the call, answers about 1.5 s after you stop talking, pushes back on what you said, raises objections you didn't prepare for, and after about 6 exchanges wraps up and asks about next steps. Its lines are spoken out loud by the prep page and show up on the glasses as THEM, with SAY as usual. While its voice plays (and for 1 s after), the mic is ignored so it isn't transcribed as you, and any line of yours that mostly repeats the client's last words is dropped as speaker echo; the mute always ends (with a timeout from the line's length if the browser never reports the end). You can start the call from the glasses or with "Start call from here" on the prep page: the glasses join it and turn their mic on either way.

### Controls (temple touchpad or R1 ring)

| Screen | Click | Double click | Swipe |
| --- | --- | --- | --- |
| Meeting list | Open brief | | Move |
| Brief | Start call | Back | |
| Live | Flag this moment | End call (asks to confirm) | |
| After | Approve follow-up | Close | |

## How it works

```
 G2 mic (16 kHz PCM, self/other speaker tag)
        │
        ▼
 glasses/  Even Hub web app ──400 ms audio──▶  server/  Node + Express
   576×288 lens UI         ◀──1 s poll────────    ├─ cuts audio at pauses, skips silence
   touchpad / ring input                          ├─ Whisper speech-to-text (Groq or OpenAI)
                                                  ├─ per client line: objection > FAQ > note match
                                                  ├─ Claude: one short SAY reply when needed
                                                  ├─ background: points, notes, objections, talk time
                                                  └─ Claude: summary, report + follow-up email
                                                        ▲
                                     prep page (server/public) ── meetings, live view, follow-up
```

- **One glance:** the lens only ever shows what they said and what to say back. Every action is one tap.
- **Fast:** objection counters and FAQ answers show instantly from your own playbook. Claude refines the reply a moment later.
- **Private:** audio is never stored. Only text is kept, on your own server. API keys never ship inside the app.
- **Safe:** nothing is sent without you. The follow-up waits for your approval.

## Run it

Needs Node.js 20.17+ (or 22.13+).

```bash
npm run install:all
cp server/.env.example server/.env     # add your keys (optional, see below)

npm run server      # terminal 1: http://localhost:8787 (prep page)
npm run glasses     # terminal 2: glasses app on http://localhost:5173
npm install -g @evenrealities/evenhub-simulator
npm run sim         # terminal 3: opens the app in the G2 simulator
```

**Keys** (in `server/.env`):

- `ANTHROPIC_API_KEY`: Claude, for live SAY replies and the follow-up.
- `STT_API_KEY`: speech-to-text. Groq is free. The default model is the full `whisper-large-v3` (set `STT_MODEL=whisper-large-v3-turbo` for speed). OpenAI works too, see `.env.example`.

Transcription accuracy without a word list: each chunk is boosted to a normal speech level before it's sent, Whisper gets the meeting title and the last ~200 characters of the conversation as context, your sentences split by a short pause are joined back into one line, and standalone "Thank you." / "Bye." are dropped unless there was clear speech behind them.
- `MIC_UNKNOWN_AS` (optional): who mic audio without a speaker tag belongs to. The simulator never tags speakers, so set `me` to test talking as the wearer. Default is `them`. Real G2 self/other tags are always used as they are.
- `MIC_DEBUG` (optional): `1` logs the mic level every second, to tune speech detection. Dropped audio is always logged with the reason.
- `MIC_OFF` (optional): `1` ignores all mic audio, for scripted demos that send every line as text.

**No keys? Demo mode.** Without keys Closer still runs end to end: type lines into the live view on the prep page (as "Them" or "Me"). Replies come from your objections, FAQ and notes, and "Keep going" when nothing matches. A ready-made meeting ("Pitch: Closer to investors") is there on first start.

**On real G2:** run the two dev servers, then `evenhub qr --port 5173` and scan it in the Even app (dev mode). Add your computer's LAN address (for example `http://192.168.1.20:8787`) to the network whitelist in `glasses/app.json`. Package with `npm run pack`.

**Checks:** `npm test --prefix server` (audio chunking and matching), `npm run build` (type checks and build).

## What existed before Nov 23

Nothing. All code was written during the hackathon. It uses the Even Hub SDK (`@evenrealities/even_hub_sdk` 0.0.16), Express, Vite, the Claude API and an OpenAI-compatible Whisper API.

## API feature requests

1. Speaker diarization with stable IDs (not just self/other) for group calls.
2. A "glanceable" notification when a cue arrives while the app is in the background.
3. On-device voice activity detection events, so apps don't stream silence.
4. A larger font size option per text container, for single-line cues.
5. Calendar access through the SDK, to auto-pick the meeting that's starting.

## Roadmap

Gmail drafts and Notion CRM sync for the follow-up, calendar auto-start, team playbooks, multi-language calls.
