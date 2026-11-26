# Closer: notes for Claude Code

Hackathon entry for Heads Up (Even Realities G2). Deadline: Nov 29 2026, 23:59 Dubai time. Submit on DoraHacks: public GitHub repo + demo video (max 3 min, simulator is fine) + short description. Track: AI Assistants & Work.

## Layout
- `server/` Node + Express + TypeScript (run with tsx). Live engine in `src/engine.ts`, playbook reply matching in `src/reply.ts`, audio chunking + Whisper in `src/stt.ts`, Claude calls in `src/claude.ts`, follow-up and after-call report in `src/followup.ts`, JSON storage in `server/data/db.json`. Prep page is `server/public/index.html` (vanilla JS).
- `glasses/` Vite + TypeScript Even Hub app. `src/display.ts` wraps the SDK (and a browser preview fallback), `src/main.ts` is the screen state machine, `src/api.ts` calls the server.

## Live screen
- During a call the lens shows only: header = timer (`2:13`), body = `THEM:` last client line (`them` or `?`, max 2 lines) + `SAY:` one suggested reply (one sentence, max 12 words / 88 chars via `fitSay` in `reply.ts`, max 2 lines; lens layout in `glasses/src/text.ts`), footer = `Tap: flag | Double: end`. Before the client speaks the body is `Listening...`.
- Reply per client line (`respondTo` in `engine.ts`). Claude on: objection counter or FAQ answer shows instantly by keyword, then Claude is always asked. It states what the client really asks (`client_asks`) and whether the instant reply answers that (`playbook_answers_it`); if not, its reply replaces the instant one (`decideReply` in `reply.ts`). It also decides if a pre-call note truly fits (`note_id`). Notes are never keyword-matched with Claude on (too loose: "first ten customers" hit "privacy-first tools"). Demo mode (no Claude key): keyword objection > FAQ > note, else `Keep going`.
- SAY stays until the client says something new. No expiry, no timers, no reminder/pace/next-point cues.
- Points covered, notes brought up, objections handled and talk ratio are tracked silently and land in `followup.report`. The glasses after-screen shows 3 summary lines + `Click: approve follow-up`. The prep page shows the full report and mirrors the THEM/SAY lens live.

## Facts about the platform
- Lens: 576x288, monochrome green, text brightness 0..4. Max 12 containers, max 8 text containers, one container must have `isEventCapture: 1`. Text container max 999 bytes.
- Call `createStartUpPageContainer` once, then `rebuildPageContainer` / `textContainerUpgrade`.
- Mic: `bridge.audioControl(true, AudioInputSource.Glasses)` after the startup page exists. Audio arrives in `onEvenHubEvent` as `audioEvent.audioPcm` (16 kHz, s16le, mono, 100 ms frames) with `speakerRole` self/other/unknown. self/other map to me/them; unknown (always the case in the simulator) maps to `MIC_UNKNOWN_AS` in `server/.env` (`them` by default, `me` to test as the wearer).
- Click events may arrive with `eventType` undefined (enum 0 omitted), treat that as click.
- Claude 5.x models think by default and thinking counts toward `max_tokens`; a low cap returns only an empty thinking block. `askClaudeJson` takes `thinking: 'off'` (live SAY: maps per model, e.g. Haiku 5.5 `disabled`, Sonnet 5.5 `between_tools`) and `effort` (follow-up: `medium`, 16000 tokens).
- Simulator: `evenhub-simulator http://localhost:5173`, add `--automation-port 9898` for scripted input and screenshots (`/api/screenshot/glasses`, `/api/input`).

## Commands
- `npm run install:all`, `npm run server`, `npm run glasses`, `npm run sim`
- `npm test --prefix server`, `npm run build`
- Package: `npm run pack` (needs `npm i -g @evenrealities/evenhub-cli`)

## Next steps
1. Run in the simulator, check text fits on the real lens font, tune lengths in `glasses/src/main.ts`.
2. Add keys to `server/.env`, test a real spoken call. Speech detection in `server/src/stt.ts` uses an adaptive noise floor (10th percentile of the last 10 s, calibrated on the first 2 s; speech = 3x floor). Set `MIC_DEBUG=1` to log mic level per second; dropped audio is always logged with the reason (`[mic] DROP`).
3. Record the demo video, push to GitHub, submit.
