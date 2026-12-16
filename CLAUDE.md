# Gemini Live Translator

Static web app (no build step; one small Vercel function in `api/`) for live speech translation with the Gemini Live API, plus a podcast subtitle page. Personal project; main users are on iPhone Safari, so mobile behaviour comes first.

Part of Shuhei's setup — the cross-project map is `~/Projects/notion-hub/CLAUDE.md`.

## Run
- Dev server: `python3 -m http.server 8765` (the "translator" entry in `.claude/launch.json`), then open http://localhost:8765.
- Not hosted on GitHub Pages. Repo: github.com/shuheiintokyo/gemini-live-translator (`main`).

## Layout
- `index.html` + `js/app.js` — main translator. Three modes: **Speak** (you talk, Gemini speaks the translation), **Listen** (transcribe + translate someone else, text only), **Talk** (two-way, tap the mic to switch speaker).
- `js/websocket.js` — Gemini Live `BidiGenerateContent` WebSocket; auto-reconnect.
- `js/audio.js` — mic capture and gapless 24 kHz PCM playback. iOS quirks live here (`unlockPlayback` must run inside a click; Safari's non-standard `interrupted` state).
- `js/config.js` — languages, Live models, voices.
- `podcast.html` + `js/podcast.js` — podcast subtitles. **Prepared** mode: Groq Whisper transcribes, Gemini translates ahead of playback (`file-subtitles.js`, `subtitle-cache.js`, `episode-audio.js`). **Live** mode: live subtitles while playing.
- `api/episode.mjs` + `js/episode-link.js` — iPhone way in: a pasted Apple Podcasts / RSS / audio link is resolved (Apple lookup API, then the show's feed) and the audio is passed through in 4 MB pieces (Vercel's response limit). Stores nothing, uses no keys.
- `DESIGN.md` — "Spectral Resonance" dark design tokens (colors, Space Grotesk type). Follow it for any UI change; Tailwind config is in `js/tailwind-config.js`.

## Keys and storage
- Users paste their own Gemini API key and Groq key in Settings; both live in `localStorage` (`gemini_api_key`, `groq_api_key`). Never hard-code or commit keys.
- Other user choices are also `localStorage` (`gemini_*`, `podcast_*`).

## Conventions
- Plain ES modules, no framework, no bundler. Keep it that way unless asked.
- Commit messages: one plain sentence describing the user-visible change (see `git log`).
- Test audio changes on iPhone Safari behaviour in mind: user-gesture unlock, screen wake lock, backgrounding.

## Untracked files to leave alone
- `goldengaiportal-translator-prompt.md`, `how-to-use-demo.mp4` — Shuhei's own files, not part of the app.
