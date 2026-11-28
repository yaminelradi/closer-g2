# Closer: notes for Claude Code

Hackathon entry for Heads Up (Even Realities G2). Deadline: Nov 29 2026, 23:59 Dubai time. Submit on DoraHacks: public GitHub repo + demo video (max 3 min, simulator is fine) + short description. Track: AI Assistants & Work.

## Layout
- `server/` Node + Express + TypeScript (run with tsx). Live engine in `src/engine.ts`, playbook reply matching in `src/reply.ts`, audio chunking + Whisper in `src/stt.ts`, Claude calls in `src/claude.ts`, follow-up and after-call report in `src/followup.ts`, JSON storage in `server/data/db.json`. Prep page is `server/public/index.html` (vanilla JS).
- `glasses/` Vite + TypeScript Even Hub app. `src/display.ts` wraps the SDK (and a browser preview fallback), `src/main.ts` is the screen state machine, `src/api.ts` calls the server.

## Aims (what the user wants from the call)
- Meetings have `aims` (up to 3, in order; `goal` mirrors aims[0] for old data, migrated on load). Prep form: "What do you want from this call?" (`f-aim1..3`). Helpers in `aims.ts`: `aimsOf`, `nextAim`, `aimAsk` ("Get them to commit to X" -> "Would you commit to X?", "Learn their X" -> "Can you walk me through your X?").
- Every SAY answers from the knowledge base (points, objections, FAQ, notes) then moves toward the next unmet aim: Claude returns `answer` (max 8 words) and `nudge` (max 6, a question toward the next aim) and `composeSay` joins them (max 16 words / 88 chars; keeps the answer whole, falls back to the plain `aimAsk` nudge, else cuts the answer at a clause; punctuation inside numbers like `$1,200` or `$1.5M` is never a clause break). Claude reports `aims_met` live (`session.aimsMet`); the follow-up re-judges each aim with evidence (`report.aims`), shown as "What you wanted" on the prep page. Wrap-ups ask `aimAsk(nextAim)`. An aim the client refuses or puts off goes in `session.aimsDeclined` (Claude's `aims_declined`): `nextAim` skips it, SAY moves to the next aim on that same reply, and `asksForDeclined` swaps out any nudge that still asks for it.

## Live screen
- During a call the lens shows only: header = timer (`2:13`), body = `THEM:` last client line (`them` or `?`, max 2 lines; when longer, `themLines` shows its last sentences with a leading "...", since the question comes at the end) + `SAY:` one suggested reply (one sentence, max 12 words / 88 chars via `fitSay` in `reply.ts`, max 2 lines; lens layout in `glasses/src/text.ts`), footer = `Tap: flag | Double: end`. Before the client speaks the body is `Listening...`.
- SAY is written as a closer (`SAY_SYSTEM`): answer what they asked in their terms, one playbook fact as proof, often a short nudge toward the goal; objections = acknowledge, reframe, one fact. Max 14 words / 2 sentences / 88 chars. The instant keyword counter is a placeholder; Claude's reply replaces it whenever it writes one.
- Wrap-ups first: if the client line asks about next steps or wraps up (`isWrapUp` in `reply.ts`), SAY = `goalAsk(meeting.goal)` ("Can we get a follow-up call this week?"), no Claude call.
- Reply per client line (`respondTo` in `engine.ts`). Claude on: objection counter or FAQ answer shows instantly by keyword, then Claude is always asked. It states what the client really asks (`client_asks`) and whether the instant reply answers that (`playbook_answers_it`); if not, its reply replaces the instant one (`decideReply` in `reply.ts`). It also decides if a pre-call note truly fits (`note_id`). Notes are never keyword-matched with Claude on (too loose: "first ten customers" hit "privacy-first tools"). Demo mode (no Claude key): keyword objection > FAQ > note, else `Keep going`.
- SAY stays until the client says something new. No expiry, no timers, no reminder/pace/next-point cues.
- Points covered, notes brought up, objections handled and talk ratio are tracked silently and land in `followup.report`. The glasses after-screen shows 3 summary lines + `Click: approve follow-up`. The prep page shows the full report and mirrors the THEM/SAY lens live.

- SAY facts come only from the knowledge base and the call. No promises: `replyViolations` (reply.ts) rejects invented numbers, dates/deadlines ("by Friday", "tomorrow", "within 48 hours") and commitments ("I'll send", "let me get back", discounts, free trials, guarantees) unless that exact phrase is in the knowledge base or aims (days the client named, like "Tuesday works", are fine). A rejected reply is rewritten once with the reason, then dropped. Unknown answers get an honest bridge ("Don't have that on hand, but..."), never "I'll follow up".
- Follow-up email (`followup.ts`): only what was said in the call, and no promises the user didn't make themselves (`emailProblems`: a client asking for data is not the user agreeing to send it). `unsaidFacts` lists playbook facts the user never said; they're passed as NEVER SAID and, if the email still mentions one (`emailMentionsUnsaid`), it's rewritten once.

## Transcription (`stt.ts`, `transcript.ts`)
- Per chunk: `normalizeGain` boosts quiet audio to ~3000 RMS (max x12, no clipping). Whisper `prompt` = meeting title + who + last ~200 chars of transcript (`buildSttPrompt`). Default model `whisper-large-v3` (`STT_MODEL`).
- "me" chunks within 1.5 s whose previous line didn't end in . ? ! are joined into one line (`shouldMerge`). Utterances carry `startMs`/`endMs` of voiced audio.
- Noise: transcripts use `verbose_json`; `noiseReason` drops chunks with no_speech > 0.6, avg_logprob < -1, both doubtful, or under 0.6 words per second of 2.5 s+ speech.
- Speaker echo: `echoOfClient` drops a "me" chunk (3+ content words) when 70%+ of its words are in the client's last 2 lines. Mic audio reaches the server up to ~1 s late, so the voice's last words arrive after "finished"; hence the 1 s mute tail. Short fragments (up to 5 words, all from the last 5 words of the client's line, first thing after it) are echo too. A tab that starts speaking a line after every tab already finished it is ignored, so it can't cut off the user's answer.
- Standalone "Thank you." / "Thanks." / "Bye." / "You." are dropped unless the chunk had 600 ms of clear speech (frames over 1.5x threshold = 3x the noise floor; threshold = 2x floor).
- Chunks with under 200 ms of clear speech aren't sent to Whisper (boosted noise makes it echo its prompt). With under 1.5 s of clear speech, a transcript made only of prompt content words ("Pitch is a") or a looping phrase is dropped.

## Practice mode (`practice.ts`)
- Prep page live view: toggle + persona (default "skeptical VC from TVM Ventures"), remembered in localStorage and auto-applied to the next call. `POST /api/sessions/:id/practice {on, persona}`.
- A 250 ms timer per session calls `practiceDue`: opening ~3 s into the call, then a reply after 1.5 s of quiet following a "me" line (never while the user talks, STT is pending or the voice plays). Client line 7 wraps up (next steps), line 8 closes, then it stops. Claude (`CLAUDE_FOLLOWUP_MODEL`, effort low) writes the line; demo mode uses `scriptedLine`.
- Lines are added as `them` with `bot: true`; the prep page speaks new bot lines with `speechSynthesis` and posts `bot-voice {speaking}` (keeps utterances referenced and has a backup timer, since Chrome can drop `onend`). `MicGate` mutes the mic: from the line being sent (word-count estimate), on start (estimate + 1 s), on finish (1 s tail). Every mute has an end time, logs `[mic] mic MUTED` / `mic UNMUTED after Xs (ignored N ms)`, and muted audio never reaches the chunker, so it can't raise the noise floor.
- The glasses join any live call (polls `/api/live` every 2 s when idle), so a call started from the prep page still gets the glasses mic. Before this, practice calls started on the prep page had no mic at all.

## Facts about the platform
- Lens: 576x288, monochrome green, text brightness 0..4. Max 12 containers, max 8 text containers, one container must have `isEventCapture: 1`. Text container max 999 bytes.
- Call `createStartUpPageContainer` once, then `rebuildPageContainer` / `textContainerUpgrade`. `EvenDisplay.show` runs lens updates one at a time with a 4 s timeout; a failed or hung update forces a full rebuild and retries the newest screen (the simulator once froze on "Writing your summary...").
- Mic: `bridge.audioControl(true, AudioInputSource.Glasses)` after the startup page exists. Audio arrives in `onEvenHubEvent` as `audioEvent.audioPcm` (16 kHz, s16le, mono, 100 ms frames) with `speakerRole` self/other/unknown. self/other map to me/them; unknown (always the case in the simulator) maps to `MIC_UNKNOWN_AS` in `server/.env` (`them` by default, `me` to test as the wearer). `MIC_OFF=1` ignores all mic audio (scripted demo recording).
- Click events may arrive with `eventType` undefined (enum 0 omitted), treat that as click.
- Claude 5.x models think by default and thinking counts toward `max_tokens`; a low cap returns only an empty thinking block. `askClaudeJson` takes `thinking: 'off'` (live SAY: maps per model, e.g. Haiku 5.5 `disabled`, Sonnet 5.5 `between_tools`) and `effort` (follow-up: `medium`, 16000 tokens).
- Simulator: `evenhub-simulator http://localhost:5173`, add `--automation-port 9898` for scripted input and screenshots (`/api/screenshot/glasses`, `/api/input`).

## Commands
- `npm run install:all`, `npm run server`, `npm run glasses`, `npm run sim`
- `npm test --prefix server`, `npm run build`
- Package: `npm run pack` (needs `npm i -g @evenrealities/evenhub-cli`)

## Next steps
1. Run in the simulator, check text fits on the real lens font, tune lengths in `glasses/src/main.ts`.
2. Add keys to `server/.env`, test a real spoken call. Speech detection in `server/src/stt.ts` uses an adaptive noise floor (10th percentile of the last 10 s, calibrated on the first 2 s; speech = 2x floor, clear speech = 3x floor). Set `MIC_DEBUG=1` to log mic level per second; dropped audio is always logged with the reason (`[mic] DROP`).
3. Rehearse with practice mode, record the demo video, push to GitHub, submit.
