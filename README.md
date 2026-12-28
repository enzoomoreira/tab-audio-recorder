# Tab Audio Recorder

[![CI](https://github.com/enzoomoreira/tab-audio-recorder/actions/workflows/ci.yml/badge.svg)](https://github.com/enzoomoreira/tab-audio-recorder/actions/workflows/ci.yml)

A Firefox (Manifest V3) extension that records the audio playing in a browser
tab and saves it locally for sampling. It captures from regular `<audio>` /
`<video>` elements, including web radios served from other sites, and pages that
synthesize sound through the Web Audio API.

## Install

[**Get it on Firefox Add-ons**](https://addons.mozilla.org/firefox/addon/tab-audio-rec/)
— requires Firefox 142 or newer.

## Features

- **Three capture strategies, tried in order** so a single Record button works
  across very different sites:
  1. **Media element** — `captureStream()` on a played `<audio>`/`<video>`,
     found by hooking `play()` in the page so it also works for detached
     `new Audio()` players (e.g. WhatsApp Web voice messages) and elements in
     closed shadow roots.
  2. **Mirror** — when the element plays media from another site that the page
     may not read, the background replays the same source muted and records it.
  3. **Web Audio** — a `document_start` hook taps the page's `AudioContext`
     destination for sites that play purely through the Web Audio API.
- **Recordings manager** with per-site filtering, sorting, an inline lazy-loading
  player, export, and delete.
- **Incremental saving**: audio chunks are saved in the browser during recording.
  Interrupted recordings retain committed audio, with preserved size/duration
  shown in the manager. Playback of an interrupted file may require repair.
- **Export format**: **Original** preserves the captured format without decoding
  and is recommended for long recordings. Optional **WAV** and **MP3** conversion
  runs in the background. New/reset settings default to Original; existing
  preferences are preserved. Export reports completed downloads and failures.
- **Settings**: bitrate (64 to 510 kbps), max recording length (duration/storage guard), export format,
  export subfolder, filename template, auto-export, storage cap with
  auto-cleanup, verbose logging.
- **Arm to record from the start**: the single Record button (and the
  `Alt+Shift+R` hotkey) records immediately when audio is already playing, or
  **arms** the tab and auto-starts the instant the next audio plays — so short
  clips are captured from the very first sample. A toolbar badge shows the
  armed/recording state while the popup is closed.
- **Hotkey**: `Alt+Shift+R` records, arms, or stops the active tab (same logic
  as the popup button; works with the popup closed).
- **DRM-aware**: EME/DRM-protected playback is detected and refused up front
  instead of saving silence.

## Build from source

Requires [Bun](https://bun.sh) and Firefox.

```bash
bun install
bun run build          # outputs to dist/
```

Then either load it temporarily or run it with auto-reload:

```bash
# Auto-reload dev session (launches a clean Firefox with the extension):
bun run start

# Or load manually: open about:debugging#/runtime/this-firefox
# -> "Load Temporary Add-on" -> pick dist/manifest.json
```

## Scripts

| Command                  | What it does                                                           |
| ------------------------ | ---------------------------------------------------------------------- |
| `bun run build`          | Production build into `dist/`                                          |
| `bun run dev`            | Rebuild on change                                                      |
| `bun run start`          | Launch Firefox with the extension (web-ext)                            |
| `bun run test`           | Vitest unit suite                                                      |
| `bun run test:watch`     | Vitest unit suite in watch mode                                        |
| `bun run test:e2e`       | Selenium E2E suite (needs Firefox + geckodriver)                       |
| `bun run lint`           | ESLint over `src`                                                      |
| `bun run lint:ext`       | `web-ext lint` over `dist` (AMO validator)                             |
| `bun run package`        | Production build, then zip into `web-ext-artifacts/` for AMO           |
| `bun run package:source` | Zip the tracked source into `web-ext-artifacts/` for AMO source review |
| `bun run format`         | Prettier write                                                         |
| `bun run format:check`   | Prettier check (no writes)                                             |

## Architecture

The source is organized by execution context, which is the natural boundary for
a WebExtension:

- `src/background/` — the orchestrator. Owns per-tab recording state, routes the
  typed message bus, runs the three-strategy `startRecording`, and the
  save/export/prune pipeline. State is persisted to `storage.session` so it
  survives the non-persistent MV3 background being suspended mid-recording.
- `src/content/` — the capture strategies (`PageRecorder`,
  `MirrorRecorder`) plus their `document_start` MAIN-world
  hooks `MediaElementHook` (taps played media elements, including detached ones)
  and `AudioContextHook` (Web Audio tap).
- `src/popup/`, `src/app/` — the two UI surfaces. `app/` is the unified
  recordings + settings tab (a hash-routed SPA with a sidebar); the popup is the
  toolbar button.
- `src/shared/` — `Repository` (IndexedDB), `Settings`, `Logger`,
  `FilenameTemplate`, `SessionState`, `AudioEncoder` (WAV/MP3 transcode).
- `src/types/` — the domain model and the discriminated-union message bus.

Recordings are stored in IndexedDB as metadata and ordered audio chunks. Stop
finalizes the chunk count; playback/export assembles the saved audio on demand.
Original export preserves bytes, while WAV/MP3 export decodes and re-encodes the
audio. Files use the `downloads` API and a user-defined filename template.

For the full internals — the message bus, the three-strategy capture pipeline,
the MV3 state machine, the export pipeline, and step-by-step change recipes — see
the developer documentation in [`docs/`](docs/README.md).

## Documentation

Developer- and agent-facing docs live in [`docs/`](docs/README.md):

- [docs/architecture.md](docs/architecture.md) — execution contexts, the typed
  message bus, and the end-to-end recording flow.
- [docs/capture.md](docs/capture.md) — the three capture strategies, media
  detection, and frame routing.
- [docs/storage-and-export.md](docs/storage-and-export.md) — IndexedDB
  persistence and the transcode/filename/download export pipeline.
- [docs/incremental-recording.md](docs/incremental-recording.md) — implementation
  plan, validation evidence and limits of incremental recording recovery.
- [docs/state-and-lifecycle.md](docs/state-and-lifecycle.md) — the per-tab state
  machine, MV3 suspension survival, and cleanup.
- [docs/development.md](docs/development.md) — build, test, the test bridge, and
  change recipes for extending the codebase.
- [docs/publishing.md](docs/publishing.md) — releasing to AMO: source submission,
  reviewer build instructions, and listing metadata.

## Permissions

Each permission is requested only for the functionality below:

| Permission                                          | Why it is needed                                                                                                                                                           |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<all_urls>` (host) + content scripts on all frames | Audio can play on any site and inside any frame; the recorder must be able to attach there.                                                                                |
| `tabs`                                              | Resolve the active tab and read its title/URL for recording metadata.                                                                                                      |
| `webNavigation`                                     | Enumerate frames to route capture/stop to the frame that actually has the audio, and clear state when a tab navigates away.                                                |
| `storage`                                           | Persist settings and in-flight recording state (`storage.session`).                                                                                                        |
| `downloads`                                         | Export saved recordings to disk.                                                                                                                                           |
| `alarms`                                            | Wake the non-persistent background for recording limits and stop timeouts.                                                                                                 |
| Web Audio hook in the MAIN world                    | Required to tap `AudioContext` audio on sites that never create a media element. It must run at `document_start` to intercept connections before the page wires its graph. |

## Privacy

The extension records audio **only** while you are actively recording a tab.
Recording media hosted on another site may request it a second time from that
same site.
Recordings and settings are stored **locally** in your browser (IndexedDB and
extension storage). Nothing is uploaded, transmitted, or shared with any server;
the manifest declares no data collection (`data_collection_permissions: none`).
Export writes files to your own Downloads folder.

## Known limitations

- **DRM/EME** content (e.g. Netflix, Spotify web player) cannot be captured —
  Firefox yields a silent stream, so it is refused up front.
- Local files (`file://`) need the **Access local files on your computer**
  permission in the extension's settings, off by default since Firefox 153.
- Audio from another site is requested a second time and recorded from that copy.
  The site can refuse it, and sources available only over plain `http` fail
  because Firefox upgrades extension media requests to `https`.
- Navigation or a browser restart ends capture. Audio already committed to
  browser storage can remain as an **Interrupted recording**, but the unsaved
  tail may be lost and playback is not guaranteed without file repair.
- Browser storage has limits. Storage failures or a pending queue that cannot
  keep up stop capture and preserve previously committed audio. Incremental saving
  is not a guarantee against disk failure, browser-data deletion, or every crash.
- **Original** is recommended for long exports. **WAV/MP3** still decode the
  complete recording and can require substantial memory. Use **Max recording
  length** to limit duration and storage use.

## License

ISC — see [LICENSE](LICENSE).
