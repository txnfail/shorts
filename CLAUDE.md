# Shorts

Desktop app (macOS + Windows) that turns raw phone videos into a vertical short (Instagram Reels, YouTube Shorts, TikTok) with AI. Electron + FFmpeg + whisper.cpp (local transcription) + Claude API. Private repo: `txnfail/shorts`.

## Language

- UI text is in **European Portuguese (pt-PT)**, never Brazilian Portuguese.
- The UI never names Claude or Anthropic: the AI is always "o Shorts" ("O Shorts está a criar a história...").
- The user writes in Portuguese; reply in pt-PT.
- Code, comments and commit messages are in English.

## Commands

```bash
npm start          # build (esbuild) + open the app
npm test           # vitest: unit tests + a real FFmpeg export test
npx tsc            # typecheck (noEmit)
```

Release: `git tag vX.Y.Z && git push && git push --tags`. GitHub Actions (`.github/workflows/windows.yml`) builds `Shorts-Setup-X.Y.Z.exe` on a Windows runner and publishes it as a GitHub Release; the version comes from the tag (`npm pkg set version`), so `package.json` does not need editing. A tag with no new commits republishes old code. The app is unsigned (SmartScreen warning). The release also carries `latest.yml`: the installed app (Windows only, via `electron-updater`) checks it at startup and shows a "Nova versão" button in the footer; nothing downloads until the user clicks. This needs the repo to be public.

## The 5 phases

1. **Importar**: drop or record videos (camera, or screen + mic). Max 5 min each (`MAX_SEC` in `src/types.ts`). FFmpeg extracts 16 kHz mono WAV, whisper.cpp transcribes with per-word timestamps.
2. **Intenção**: the user records or types what the short should be, target duration (15 s – 5 min) and tone.
3. **História**: one Claude call with transcripts + ~120 sample frames (Claude can't watch video or hear audio) → ordered segments (video, start, end, crop left/center/right) + narration lines. Structured output (Zod).
4. **Narração**: several takes per line; each is transcribed and measured (ebur128 loudness, silencedetect); one Claude call picks the best take per line.
5. **Exportar**: one FFmpeg filter graph: trim + crop to 1080×1920, concat, narration with `adelay`, original audio ducked with `sidechaincompress`, ASS captions (word-by-word highlight) burned in.

## Layout

```
src/types.ts          shared types, MAX_SEC, Status (text + pct for the progress bar)
src/main/index.ts     window, IPC handlers, projects (list/open/trash), recordings
src/main/media.ts     FFmpeg (probe, toWav, toMp4, measure, frames, exportShort) + whisper.cpp
src/main/ai.ts        Claude calls, settings (encrypted key, monthly spend cap)
src/main/text.ts      pure helpers: Whisper JSON → words, transcript lines, ASS captions
src/preload.ts        contextBridge: api.call(name, ...args), status/warn events
src/renderer/         plain TS + HTML, no framework; one render() per screen
build/icon.svg|png    app icon (PNG exported with Inkscape, 1024 px)
bin/                  whisper-cli(.exe) + DLLs, git-ignored, per machine
```

## Conventions and gotchas

- Every IPC handler returns `{ ok }` or `{ error }`; the renderer's `act()` locks buttons, shows errors in the footer and re-renders. Long work reports progress with `status(text, pct)`.
- Model output and renderer input are trust boundaries: `validateStory` clamps times and re-indexes lines; `ownProject` only accepts folders directly inside the projects folder; `merge` only takes editable fields.
- Claude: model `claude-opus-5-5`, adaptive thinking, effort `medium`, server-side refusal fallback (`fallbacks: 'default'`). Each call's cost is added to `settings.json` and calls are blocked above the user's monthly cap. The real limit is the spend limit on the key's workspace in the Claude Console.
- Whisper runs with `-l pt`: `-l auto` misreads short Portuguese clips as Spanish.
- Whisper flags matter: `-ml 1 -sow` (per-word timestamps), `--vad` + Silero model and `-sns` (without them Whisper invents text on non-speech audio), `-ng` on Intel Macs only (Metal is ~8× slower there). Models (`ggml-small.bin`, `ggml-silero-v6.2.0.bin`) download on first use into `userData/models`.
- whisper-cli lookup: `WHISPER_BIN`, then `resources/bin` (packaged), then `bin/` (dev), then PATH.
- This dev Mac is Intel (x86_64): Homebrew has no bottles for it, so whisper.cpp is built from source with cmake. The Command Line Tools lack C++ headers in the toolchain path: pass `-DCMAKE_CXX_FLAGS="-isystem $(xcrun --show-sdk-path)/usr/include/c++/v1"`.
- `ffmpeg-static` downloads the binary for the OS that runs `npm install`, so the Windows installer must be built on Windows (CI). It is `asarUnpack`ed.
- Captions are written to `captions.ass` in the project folder and FFmpeg runs with that folder as cwd, which avoids escaping Windows drive letters in the filter.
- MediaRecorder webm has no duration header: recordings are re-encoded to mp4 (`toMp4`) before import.
- electron-builder output goes to `release/` (`dist/` is the esbuild output).

## Data

- Settings: `~/Library/Application Support/shorts/settings.json` (Windows: `%APPDATA%\shorts`), API key encrypted with Electron `safeStorage`.
- Projects: `userData/projects/<timestamp>/project.json` plus WAVs, frames, recordings, `captions.ass`, `short.mp4`.

## Not done yet (ideas from "Skills a investigar")

Animated captions with Remotion (Claude Shorts), sound effects from Freesound CC0 / sfxwright, direct publishing (Pozy), face-aware auto-crop, code signing, system-audio capture on macOS.
