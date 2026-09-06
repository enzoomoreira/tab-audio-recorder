# Development

How to build, run, and test the extension, how the test bridge works, and
step-by-step recipes for the common ways the codebase gets extended. If you are
an agent making a change, the [Change recipes](#change-recipes) section is the
fastest way to find every file you need to touch.

## Prerequisites

- [Bun](https://bun.sh) (package manager + script runner)
- Firefox
- For E2E only: the `geckodriver` npm wrapper (dev dependency). Its `download()`
  API resolves the cached executable, downloading it on first use.

## Build and run

```bash
bun install
bun run build        # production build -> dist/
bun run dev          # rebuild on change
bun run start        # launch a clean Firefox with the extension (web-ext)
bun run package      # production build, then zip dist/ into web-ext-artifacts/ for AMO
```

To load manually instead of `web-ext`: open `about:debugging#/runtime/this-firefox`
-> "Load Temporary Add-on" -> pick `dist/manifest.json`.

### Packaging for AMO

`bun run package` runs a production build (no test bridge) and then
`web-ext build` to produce the submittable zip under `web-ext-artifacts/`. Upload
that zip to [addons.mozilla.org](https://addons.mozilla.org/developers/). The
manifest pins `browser_specific_settings.gecko.strict_min_version` to `142.0` —
the minimum Firefox (desktop + Android) that supports the
`data_collection_permissions` declaration; it also covers the `world: "MAIN"`
content scripts (Firefox 128) that capture strategies 1 and 3 rely on, which
keeps `web-ext lint` warning-free.

### Build pipeline

`vite.config.ts` drives the build with `vite-plugin-web-extension`:

- `root: 'src'`, output to `../dist`, emptied each build.
- The plugin reads `src/manifest.json`, bundles `background`, the two content
  scripts, and the HTML entry points. `app/index.html` is listed as an
  `additionalInput` because the crawl of the manifest's `action`/`options_ui`
  does not reach it reliably on its own.
- `target: 'firefox'` — the plugin emits an MV3 manifest shaped for Gecko.

### The `__TEST_BRIDGE__` flag

`vite.config.ts` injects a build-time boolean `__TEST_BRIDGE__` via `define`
(declared in `src/globals.d.ts`):

- `bun run test:e2e` sets `VITE_TEST_BRIDGE=true`, so the flag is `true`.
- `bun run build` does **not** set it, so it is `false` and the minifier strips
  every `if (__TEST_BRIDGE__) { ... }` block as dead code — including the
  diagnostic log buffer in `Logger.ts`.
- `vitest.config.ts` (unit) also `define`s it as `false`, so shared modules that
  read the flag (e.g. `Logger`) run under happy-dom without a `ReferenceError`.

This matters for security. The bridge (`src/content/index.ts`,
`src/background/index.ts`) lets a page on `localhost`/`127.0.0.1` trigger
record/arm/stop by dispatching a `tab-audio-recorder-cmd` custom event
(`START` / `STOP` / `ARM`), and exposes `TEST_GET_LOGS` to read the background's
diagnostic log buffer. It must never
ship in production, or any localhost page could start a silent capture. The
double guard — build-time strip **and** a runtime hostname check — means the
production build carries no bridge behavior. The content side is stripped
whole (no `tab-audio-recorder-cmd` listener); in the background bundle the four
`TEST_*` switch cases survive only as empty labels that return `undefined`,
exactly like `default` — the handler bodies, and `getLogBuffer` with them, are
gone. Grepping `dist/` for `TEST_` therefore returns four inert hits, not a
leaked bridge.

## Testing

Two suites with very different scopes.

### Unit tests

```bash
bun run test         # vitest run
bun run test:watch   # vitest watch
```

- Config: `vitest.config.ts`. Environment `happy-dom`, includes `src/**/*.test.ts`.
- `test/setup.ts` wires the test environment: installs `fake-indexeddb`, polyfills
  `HTMLMediaElement.HAVE_*` constants happy-dom omits, aliases `jest` to `vi` so
  `jest-webextension-mock` loads and provides `browser.*`, and polyfills
  `webNavigation.getAllFrames`.
- Coverage thresholds are enforced (statements/lines 85, functions 80, branches
  70). They cover the logic-heavy background/shared/content modules; browser-only
  `MediaRecorder` and UI paths are left to E2E.

Tests live next to their subject (`Foo.ts` -> `Foo.test.ts`). Logic-heavy modules
covered today: `Orchestrator`, `RecordingsService`, `SessionState`, `Settings`,
`Repository`, `AudioEncoder`, `FilenameTemplate`, `NetworkRecorder`. The MAIN-world hooks
(`MediaElementHook`, `AudioContextHook`) and their ISOLATED drivers are covered
end-to-end by the Selenium suite, since they need a real `MediaRecorder`.

### End-to-end tests

```bash
bun run test:e2e     # builds with the bridge, then runs the Selenium suite
```

- Config: `vitest.e2e.config.ts`. Environment `node`, includes `test/e2e/**/*.test.ts`,
  long timeouts, `fileParallelism: false` (one Firefox at a time).
- `test/e2e/fixture.ts` builds a Firefox driver, sets autoplay-permitting prefs,
  and installs the **unpacked `dist/`** as a temporary add-on via
  `driver.installAddon(DIST_DIR, true)`. It throws if `dist/` is missing, so the
  build must run first (the `test:e2e` script chains them).
- The extension's origin UUID is randomized per profile, so `extensionBaseUrl`
  switches Marionette to the privileged **chrome** context and asks
  `WebExtensionPolicy.getByID(...).mozExtensionHostname` to discover it at
  runtime, yielding the `moz-extension://<uuid>` base.
- `test/e2e/server.ts` serves `test-pages/` over two random ports (a second port
  exists so an iframe can be genuinely cross-origin).
- `test/e2e/helpers.ts` drives recordings through the test bridge
  (`startRecording`/`stopRecording`/`armRecording` dispatch the custom event;
  `stopRecording` then waits a short settle window so the save lands before any
  navigation tears the recorder down) and asserts results by reading IndexedDB
  through the app page's runtime messaging. On a failed test, `dumpDiagnostics`
  saves a screenshot to `e2e-artifacts/` and prints the background log buffer
  (via `TEST_GET_LOGS`) so a red test shows _why_, not just "got null".
- `test/e2e/globalSetup.ts` reaps leaked geckodriver processes after the run. On
  Windows, selenium's `driver.quit()` does not reliably kill the geckodriver child
  (mozilla/geckodriver#1220); orphans accumulate and make a later run hang in
  `Builder.build()`. The hook snapshots geckodriver PIDs before the suite and
  kills only the ones it started, so `bun run test:e2e` self-cleans for any dev.
  Firefox is never matched by name — `taskkill /T` takes the test's child browser
  down with its geckodriver, and matching `firefox.exe` would also kill a window
  the dev opened during the run. (The hook cannot run if vitest is hard-killed
  with Ctrl-C — then clear leftovers manually.) A full run takes ~70-95s
  depending on the machine (10 capture cases × up to 60s each); that is normal,
  not a freeze.

The `test-pages/` fixtures map one-to-one onto capture paths — see the
[strategy/test-page map](capture.md#strategy-and-e2e-test-page-map).

**This suite is run locally before a release, not in push/PR CI.** Capture only
works when a media element actually plays, which needs a real, clocked audio
output device. GitHub-hosted ubuntu runners no longer provide one (the image
dropped its default device; a PulseAudio null sink is not enough; the Azure
kernel ships no `snd-aloop` loopback), so the suite cannot pass there — it is
gated to a manual, non-blocking `workflow_dispatch` job in `.github/workflows/ci.yml`.
The push/PR `check` job (lint, typecheck, unit, build, `web-ext lint`) is the
blocking gate. Run `bun run test:e2e` locally (12/12 green on a real desktop).

## Lint and format

```bash
bun run lint         # eslint over src
bun run lint:ext     # web-ext lint over dist (AMO validator)
bun run format       # prettier --write .
bun run format:check # prettier --check .
```

`lint:ext` runs the same validator Mozilla Add-ons (AMO) uses, against the built
`dist/`. Keep it clean — it is why the UI builds DOM structurally instead of from
HTML strings.

## Conventions

- **TypeScript strict**, plus `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`,
  `verbatimModuleSyntax`, `isolatedModules` (see `tsconfig.json`). Expect to handle
  `undefined` from array/Map access and to use `import type` for type-only imports.
- **No `as` casts on messages** — narrow the discriminated union with a `switch`
  on `type` instead.
- **Untrusted input stays typed as the closed union.** The background treats
  inbound messages as `InboundMessage` and never trusts a payload before narrowing.
- **Logging** goes through `createLogger(tag)`; `debug` is gated behind the
  `verboseLogging` setting, `info`/`warn`/`error` always print. The content script
  loads this setting before handling capture commands and synchronizes changes
  with both MAIN-world hooks without reloading the page. Enable verbose logging
  in Settings, show debug messages in Firefox's Browser Console, and filter by
  `TabAudioRec`. If content messages are missing, enable the console's
  multiprocess mode (needed in the reported Firefox reproduction).
  Diagnostics include media eligibility and capture targets, Web Audio context
  state, capture IDs, command reply latency, recording duration, and committed
  chunk counts/bytes. Chunk storage logs only the first commit and final summary;
  audio payloads are not logged.

## Change recipes

The highest-leverage reference for an agent: the exact set of files to touch for
each common change. File paths are the source of truth; line numbers drift.

### Add a capture strategy

1. **Recorder class** in `src/content/` implementing `IRecorder` (or the more
   specific `INetworkRecorder` from `src/types/index.ts`): `start(...)`,
   `stop(): Promise<CaptureResult>`, `isRecording()`, and an `onError` callback.
   Accept the background-allocated `captureId`, write ordered chunks through
   `ChunkSink`, and drain writes before returning completion metadata. Do not
   retain all audio or return a whole-recording Blob from Stop.
   If the strategy must reach page-world objects the ISOLATED script cannot (a
   detached element, an `AudioContext`), pair it with a self-contained
   `document_start` MAIN-world hook and talk over `window.postMessage` — see
   `MediaElementHook` / `AudioContextHook`.
2. **Message type** — add `START_<X>_CAPTURE` to `BgToContentMessage` in
   `src/types/index.ts`.
3. **Content handler** — in `src/content/index.ts`, add an `if (message.type === ...)`
   branch and a `handleStart<X>` that instantiates the recorder, wires `onError`
   via `wireErrors`, and sets `activeRecorder`.
4. **Orchestrator** — in `Orchestrator.startRecording`, add the strategy in the
   fallback chain in priority order; allocate ownership through `startInFrame`,
   then on success call `markRecording(tabId, frameId, ...)`.
   If the strategy needs a detection signal, add it to `SessionState`.
5. **Test** — add a `test-pages/` fixture and a case in `test/e2e/capture.test.ts`.

### Add a setting

1. **Model** — add the field to the `Settings` interface and `DEFAULT_SETTINGS`
   in `src/shared/Settings.ts`. `merge()` makes it backward-compatible automatically.
2. **Settings UI** — add the control to the settings view in `src/app/index.html`,
   a DOM ref and read/write wiring in `src/app/settings.ts` (`applyToForm` +
   `readForm`), and the change listener in `bindEvents`.
3. **Consumer** — read it via `getSettings()` wherever it applies (usually the
   orchestrator or an encoder). For live reaction, subscribe with
   `onSettingsChanged`.

### Add a message type

1. Add the variant to the right union in `src/types/index.ts`
   (`PopupToBgMessage`, `AppToBgMessage`, `ContentToBgMessage`, or
   `BgToContentMessage`). Background-inbound unions are aggregated into
   `InboundMessage`.
2. Add a `case` to the relevant `switch`/`if` router:
   background in `src/background/index.ts`, content in `src/content/index.ts`.
   Return a `Promise` for request/response, `undefined` for fire-and-forget.
3. Send it from the originating UI/realm. Popup/app -> background calls go
   through the typed `sendToBackground` wrapper (`src/shared/messaging.ts`) — add
   the new request's response type to its `ResponseFor` map. Background ->
   content uses `browser.tabs.sendMessage` with a `{ frameId }`; content ->
   background fire-and-forget uses `browser.runtime.sendMessage` directly.

### Add an export format

1. **Format metadata** — add the key to `ExportFormat` in `src/types/index.ts`
   and entries to `FORMAT_META`, `EXPORT_FORMAT_LABELS` and `EXPORT_FORMATS` in
   `src/shared/exportFormats.ts` (MIME type, extension, label).
2. **Encoder** — add an `encode<X>(pcm, ...)` in `src/shared/PcmEncoder.ts`, extend
   the Worker request types and dispatch in `encoding.worker.ts`, and update
   `AudioEncoder.ts` if the format requires different decoding options. Keep CPU
   encoding in the Worker and conversion inside the shared serial queue.
3. The settings dropdown and filename preview pick up the new format
   automatically from the format metadata. Original is a pass-through option,
   with its extension selected by `originalExtension` from the actual MIME type;
   extending its MIME mapping does not require a decoder.

### Validate incremental recording and export

Unit fixtures now allocate sessions and append chunks before finalization, and
download mocks emit completion events rather than treating a returned download ID
as success. These are not substitutes for long-running Firefox checks.

For a release containing capture/storage changes, check all three strategies,
natural media end, Stop with pending writes, tab closure/navigation, browser restart,
storage failure, and Original playback/export. Verify saved metadata and chunk
ordering separately from playable recovery. An interrupted prefix may need repair;
the implementation has no remuxer. WAV/MP3 still decode the full recording, so
compare their memory use with Original and do not describe them as streaming export.
Record actual durations/results; no fixed long-recording reliability threshold is
established by these implementation checks.

`bun run scripts/debug/verify-export-worker-firefox.ts` installs the production
build in an isolated Firefox profile, exports five minutes of stereo PCM to MP3
while a second capture keeps committing chunks, then verifies the downloaded MP3
by decoding the actual file and exports the captured audio to WAV. Build `dist`
first. It uses example.com and generated audio, without a local server.

If the host audio device cannot start, set `QA_MOCK_AUDIO=true` to use Firefox's
`media.cubeb.force_mock_context` test backend in that isolated profile. This
validates the real extension, Worker, storage and download pipeline, but does
not validate the host audio device. On 2026-09-06 this mode exported a 300-second
source in 22.6 seconds while another capture committed 231,803 bytes; the maximum
sampled background response time was 47 ms. The downloaded MP3 decoded to
300.042 seconds with nonzero audio; the WAV's RIFF data size matched its bytes.
The default device's `AudioContext.resume()` also stalled without the extension,
so that run is not claimed as hardware audio validation.

An additional closed-view check used a 600-second stereo source and a 25-second
event-page idle timeout: the MP3 download completed (9,600,522 bytes) with the
manager closed and no capture running. Without active-job API activity, an
accelerated one-second idle check suspended the background and produced no
download. The conversion now makes a lightweight runtime API call every 20
seconds and clears that interval in `finally`; Workers alone do not keep a
Firefox event page alive.

### Add a filename template variable

1. Add the token to `TEMPLATE_VARIABLES` and a resolver to `RESOLVERS` in
   `src/shared/FilenameTemplate.ts`.
2. Update the substitution + validation regexes in the same file (they enumerate
   the allowed variable names).
3. The settings page preview and validation update automatically.
