# Closer: notes for Claude Code

Hackathon entry for Heads Up (Even Realities G2). Deadline: Nov 29 2026, 23:59 Dubai time. Submit on DoraHacks: public GitHub repo + demo video (max 3 min, simulator is fine) + short description. Track: AI Assistants & Work.

## Layout
- `server/` Node + Express + TypeScript (run with tsx). Cue engine in `src/engine.ts`, audio chunking + Whisper in `src/stt.ts`, Claude calls in `src/claude.ts`, follow-up in `src/followup.ts`, JSON storage in `server/data/db.json`. Prep page is `server/public/index.html` (vanilla JS).
- `glasses/` Vite + TypeScript Even Hub app. `src/display.ts` wraps the SDK (and a browser preview fallback), `src/main.ts` is the screen state machine, `src/api.ts` calls the server.

## Facts about the platform
- Lens: 576x288, monochrome green, text brightness 0..4. Max 12 containers, max 8 text containers, one container must have `isEventCapture: 1`. Text container max 999 bytes.
- Call `createStartUpPageContainer` once, then `rebuildPageContainer` / `textContainerUpgrade`.
- Mic: `bridge.audioControl(true, AudioInputSource.Glasses)` after the startup page exists. Audio arrives in `onEvenHubEvent` as `audioEvent.audioPcm` (16 kHz, s16le, mono, 100 ms frames) with `speakerRole` self/other/unknown.
- Click events may arrive with `eventType` undefined (enum 0 omitted), treat that as click.
- Simulator: `evenhub-simulator http://localhost:5173`, add `--automation-port 9898` for scripted input and screenshots (`/api/screenshot/glasses`, `/api/input`).

## Commands
- `npm run install:all`, `npm run server`, `npm run glasses`, `npm run sim`
- `npm test --prefix server`, `npm run build`
- Package: `npm run pack` (needs `npm i -g @evenrealities/evenhub-cli`)

## Next steps
1. Run in the simulator, check text fits on the real lens font, tune lengths in `glasses/src/main.ts`.
2. Add keys to `server/.env`, test a real spoken call. Tune `SILENCE_RMS` in `server/src/stt.ts` if speech is missed or silence gets sent.
3. Record the demo video, push to GitHub, submit.
