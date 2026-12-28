# Capture strategies

A single Record button has to work across wildly different sites: a plain
`<audio>` tag, a YouTube-style `<video>`, a web radio that streams MP3 over the
network, and a synth that plays purely through the Web Audio API. Tab Audio
Recorder handles this with **three capture strategies tried in order**, each a
fallback for the previous one. This document explains the order, what each
strategy needs, and the per-strategy implementation details.

The selection logic lives in `Orchestrator.startRecording`
(`src/background/Orchestrator.ts`). The actual capture runs in the content
script (`src/content/index.ts`), which instantiates one of the three recorder
classes.

## Strategy order and selection

```
startRecording(tabId)
  1. findFrameWithMedia(tabId)              -> a frame with an eligible playing media element?
        yes -> START_CAPTURE                -> MediaElementRecorder / MediaElementHook
  2. findFrameWithStreamURL(tabId)          -> a sniffed audio stream URL?
        yes -> START_NETWORK_CAPTURE        -> NetworkRecorder
  3. for each frame: START_WEBAUDIO_CAPTURE -> probe AudioContext, tap it
        yes -> WebAudioRecorder
  none -> { ok: false, error: 'No audio source detected ...' }
```

The order is deliberate: element `captureStream` is the highest-fidelity and most
common case, network fetch is exact when a discrete stream URL exists, and the
Web Audio tap is the catch-all for synthesized audio that never touches a media
element. The first strategy that returns `{ ok: true }` wins; the tab is marked
`recording` and the optional max-duration timer is armed.

Before each start/arm command, `startInFrame` allocates an IndexedDB capture
session and includes its `captureId`. Chunks, completion, armed-start and error
messages must match that tab/frame/session. Failed attempts and losing armed
frames discard their allocated sessions.

### Frame routing

Audio can live in any frame, so capture is addressed per `frameId`, not per tab:

- `listFrameIds(tabId)` enumerates frames via `browser.webNavigation.getAllFrames`
  and sorts them **top frame (0) first**, so the top document is preferred when
  several frames have media.
- `findFrameWithMedia` sends `CHECK_MEDIA` to each frame and returns the first
  that answers `{ playing: true }` — an element with `paused === false`,
  `muted === false`, `volume > 0`, and `readyState >= 2`. Paused, muted or
  zero-volume elements do not qualify for immediate element capture. This checks
  element state, not audio samples or the browser/OS mute state. Frames without our content script (e.g.
  `about:`, `chrome://`) simply throw and are skipped.
- The chosen `frameId` is stored in `SessionState` (`activeFrame`) so `STOP_CAPTURE`
  later reaches the exact frame that is recording.

This is why both content scripts are injected with `all_frames: true`: a
cross-origin iframe is unreachable from the top document's DOM, but the browser
still injects our content script into it, and `frameId` routing delivers
start/stop to it directly.

## Strategy 1: Media element (`captureStream`)

Used when the page plays an `<audio>` or `<video>` element. Two pieces: the
MAIN-world `MediaElementHook` tracks and captures the element, and the
ISOLATED-world `MediaElementRecorder` drives it.

### Why the MAIN world

A media element can play without ever being in the document: a page can do
`new Audio(blobUrl).play()` and never call `appendChild`. WhatsApp Web does
exactly this for voice messages (the decrypted Opus blob is fed to a detached
element). Such an element is invisible to `document.querySelectorAll('audio')`,
and the ISOLATED content script cannot patch the page's own
`HTMLMediaElement.prototype` to intercept playback either. So the element half
runs in the **MAIN** world, like the Web Audio hook. Patching the prototype there
also catches elements inside **closed** shadow roots, which a DOM walk cannot
reach.

### MediaElementHook (`src/content/MediaElementHook.ts`) — MAIN world

Runs at `document_start` so it patches `HTMLMediaElement.prototype.play` before
any page script runs. It cannot use `browser.*`:

- **Tracks every played element.** Each `play()` call records the element in a
  most-recent-last list, capped at 16 so a long-lived page cannot grow it
  unbounded (holding references also pins detached elements against GC). This
  catches attached elements, detached `new Audio()` elements, and elements inside
  closed shadow roots alike.
  A capturing `play` event listener also observes document media started through
  native controls or autoplay, which do not call the JavaScript wrapper.
- **Picks the capture target** on `START`: rechecks the eligibility conditions
  above, preferring a video, otherwise the most recently tracked eligible element.
  There is no fallback to a paused or muted element if the earlier probe is stale.
- **Arm + auto-start.** On `EL_ARM` the hook sets an armed flag. Tracked elements,
  including detached ones, are observed through `playing` and `volumechange`;
  document `play` events also cover native controls and autoplay. Capture starts
  on the observed element only when it satisfies the same eligibility conditions,
  with **no background round-trip**. Muted playback leaves the arm pending until
  an eligible event, such as unmuting while playback continues.
  It reports the outcome with a spontaneous `EL_ARM_FIRED`, which
  the ISOLATED driver forwards to the background as `ARMED_STARTED`. `EL_DISARM`
  cancels a pending arm; `EL_ABORT` discards a capture a losing frame started in a
  multi-frame race.
- **DRM/EME refusal.** If the chosen element has `mediaKeys`, capture would yield
  silence under Firefox's EME policy, so it is refused up front with a clear error
  instead of saving a silent file. (E2E: `13-drm-fake`.)
- **Waits for the audio track.** `captureStream()` at the instant playback starts
  can return a stream whose audio track has not been added yet (element
  `readyState` 0). The hook waits briefly (`addtrack` / `playing` events, 3s cap)
  so it does not start recording an empty stream.
- **Audio tracks only.** A `<video>` capture carries a video track too, which
  `MediaRecorder` rejects under an audio-only mimeType, so only audio tracks reach
  the recorder. (The "YouTube bug" the E2E test `02-video-with-audio` guards
  against.) Zero audio tracks throws.
- **Continuous recording across tracks.** Loading a new `src` ends the element's
  captured tracks and adds new ones. `StreamRecorder` (`src/shared/StreamRecorder.ts`)
  records a Web Audio destination instead of the element's own stream, so its
  single `MediaRecorder` keeps running while tracks come and go. With no live
  track it pauses, so gaps between tracks add no silence. Players that use one
  element per track are followed when the captured element pauses and another one
  plays.
- **Chunking.** `PageCapture` (`src/content/PageCapture.ts`), shared with the Web
  Audio hook, records `audio/webm;codecs=opus`;
  `recorder.start(1000)` requests chunks at roughly one-second intervals, but
  scheduling can delay or enlarge them. Each chunk is sent through the ISOLATED
  `ChunkSink` for IndexedDB storage and acknowledged after commit. The hook caps
  pending work at 16 chunks / 8 MiB and stops on storage failure or acknowledgment
  timeout. A spontaneous mid-capture `onerror` reports `EL_ERROR`, which the ISOLATED
  driver forwards as `RECORDING_ERROR`.
- **Natural end and cancellation.** If media ends before the user presses Stop,
  the hook flushes the pending chunk and waits, paused, for the next track or for
  Stop. Stop, abort and error
  release the captured tracks; cancellation also invalidates a start waiting for
  its first audio track.

### MediaElementRecorder (`src/content/MediaElementRecorder.ts`) — ISOLATED world

The ISOLATED half the orchestrator drives. Because the element lives in the MAIN
world (and may be detached, so unreachable from here), detection and capture both
happen in the hook; this class just speaks a small `window.postMessage` protocol:

| ISOLATED -> MAIN (`tab-audio-recorder`)            | MAIN -> ISOLATED (`tab-audio-recorder-page`)                    |
| -------------------------------------------------- | --------------------------------------------------------------- |
| `EL_PROBE`                                         | `EL_PROBE_RESULT { found, playing }`                            |
| `EL_START { bitrate, captureId }`                  | `EL_STARTED { ok, error? }`                                     |
| `EL_STOP`                                          | `EL_STOPPED { ok, captureId, chunkCount, mimeType, ... }`       |
| `EL_ARM { bitrate, captureId }`                    | `EL_ARM_FIRED { ok, captureId, error? }` (on eligible playback) |
| `EL_CHUNK_ACK { captureId, sequence, ok, error? }` | `EL_CHUNK { captureId, sequence, blob, startedAt, endedAt }`    |
| `EL_DISARM` / `EL_ABORT`                           | — (no reply)                                                    |
| (passive listen)                                   | `EL_ERROR { error }` (spontaneous mid-capture)                  |

- `probe()` (1s timeout) answers the `CHECK_MEDIA` frame check: has the page
  played any tracked element (`found`), and does one satisfy the playback
  eligibility conditions (`playing`)? `findFrameWithMedia` gates Strategy 1 on
  `playing`. If none qualifies, the strategy is skipped without error.
- `arm()` / `disarm()` / `abort()` send `EL_ARM` / `EL_DISARM` / `EL_ABORT`; a
  passive listener turns the hook's spontaneous `EL_ARM_FIRED` into the recorder
  becoming active (success) or an `onArmFailed` callback (e.g. DRM).
- `start()` / `stop()` wait for the matching reply (10s timeout). Chunks cross
  the postMessage boundary and then runtime messaging while recording. Stop
  checks the capture ID and drains the ordered `ChunkSink` before reporting
  completion; it sends no whole-recording Blob.
  A stop timeout aborts the hook and removes passive listeners before returning
  an error, so the next capture can start cleanly.

> The Web Audio hook (Strategy 3) shares this `tab-audio-recorder` /
> `tab-audio-recorder-page` channel; the two stay apart through distinct message
> types (`EL_*` here vs `PROBE`/`START`/`STOP` there).
> These tags route messages; they do not authenticate the MAIN world against the
> page's own scripts.

## Strategy 2: Network stream (fetch)

Only eligible when the cached URL exactly matches `currentSrc` of a tracked
media element currently playing with sound enabled in the same frame. A fetched
or preloaded audio resource alone is not evidence of playback.

### Detection (`src/background/index.ts`)

`browser.webRequest.onHeadersReceived` watches every response and inspects its
`Content-Type`. When it starts with `audio/`, or contains `mpegURL` (HLS) or
`ogg`, the URL is cached for that `(tabId, frameId)` via
`Orchestrator.onMediaURLDetected` -> `SessionState.addStreamURL`. This runs
continuously in the background, so by the time the user clicks Record the URL is
usually already cached.

`findFrameWithStreamURL` then prefers the top frame's cached URL, falling back to
the first frame that has one. Before fetching it, the content script probes the
page hook again and checks its `playingSources`. A nonmatching candidate is
skipped without error; the orchestrator continues to Web Audio and can arm if
there is no eligible output. DOM capture still takes priority. Sources without
a matching media element are not automatically fetched.

### NetworkRecorder (`src/content/NetworkRecorder.ts`)

- `start()` waits for a successful response with a readable body and its first
  data read, with a 10-second initialization deadline. Startup failure rejects
  the attempt so the orchestrator can continue to Web Audio. Response MIME types
  and redirected URLs are also checked for playlists; this recorder does not
  fetch or assemble HLS segments.
- `fetch(url, { signal })` with an `AbortController`; response chunks are split
  into pieces of at most 1 MiB, written through `ChunkSink`, and acknowledged
  before reading further. No full-recording byte array is retained by this class.
- `stop()` aborts the fetch, waits for the read loop and pending writes, then
  reports the capture ID, committed chunk count and wall-clock duration.
- MIME type uses the response `Content-Type` when available and not
  `application/octet-stream`; otherwise it is guessed from the URL extension
  (`.ogg`/`.opus` -> `audio/ogg`, `.aac` -> `audio/aac`, `.webm` -> `audio/webm`,
  else `audio/mpeg`). Unknown original-export MIME types fail explicitly.
- A network/storage failure after startup fires `onError`; startup failures reject
  `start()` directly. A normal abort from `stop()` is silent.

This strategy records the raw stream bytes as delivered — it does not go through
`MediaRecorder`.

## Strategy 3: Web Audio API hook

Used as the catch-all when a page synthesizes sound through the Web Audio API and
never creates a media element (synths, sequencers, game audio, some DAWs). This
is the only strategy that needs code in the page's **MAIN** world, because the
`AudioContext` instances are page objects the ISOLATED content script cannot
reach directly.

### AudioContextHook (`src/content/AudioContextHook.ts`) — MAIN world

Runs at `document_start` so it patches things **before** the page builds its
graph. It cannot use `browser.*`. What it does:

- **Wraps `AudioNode.prototype.connect`.** Whenever any node connects to an
  `AudioDestinationNode` (the speakers), the hook also connects it to a
  per-context `MediaStreamAudioDestinationNode` ("the tap"). The original
  `output` index is preserved so split graphs mirror the right channel. Mirroring
  is wrapped in try/catch and must never break the page's real audio.
- **Wraps `AudioNode.prototype.disconnect`** symmetrically, so dynamic graphs
  (DAWs, sequencers) keep the tap in sync with what the user actually hears.
- **Wraps the `AudioContext` / `webkitAudioContext` constructors** so every
  context the page creates is tracked in a set.
- Tracks successful mirrored output connections, including duplicate connects
  and disconnect overloads. Only running contexts with such connections qualify;
  a context that exists but has no output connection is ignored. Multiple eligible
  contexts fail with an explicit ambiguity error rather than selecting one
  arbitrarily. A connected graph can still be silent; this is not a signal-level
  detector or a mixer between contexts.
- On `START`, it uses the single eligible context and records the tap's stream
  through the same `PageCapture` as the element hook.

### WebAudioRecorder (`src/content/WebAudioRecorder.ts`) — ISOLATED world

The ISOLATED-world half that the orchestrator drives. Because it cannot call into
the MAIN world directly, it speaks a small `window.postMessage` protocol:

| ISOLATED -> MAIN (`tab-audio-recorder`)         | MAIN -> ISOLATED (`tab-audio-recorder-page`)              |
| ----------------------------------------------- | --------------------------------------------------------- |
| `PROBE`                                         | `PROBE_RESULT { hasContexts }`                            |
| `START { bitrate, captureId }`                  | `STARTED { ok, error? }`                                  |
| `STOP`                                          | `STOPPED { ok, captureId, chunkCount, mimeType, ... }`    |
| `CHUNK_ACK { captureId, sequence, ok, error? }` | `CHUNK { captureId, sequence, blob, startedAt, endedAt }` |
| (passive listen)                                | `ERROR { error }` (spontaneous mid-capture)               |

- `probe()` (1s timeout) checks for running contexts with mirrored output
  connections. With none, the strategy is skipped without error; ambiguity is
  reported by `start()`.
- `start()` / `stop()` wait for the matching reply (10s timeout). The shared
  `ChunkSink` stores ordered chunks during recording; Stop validates the session
  ID and drains the sink before returning completion metadata.

## Capture output

Every strategy produces a `CaptureResult` (`src/types/index.ts`):

```ts
interface CaptureResult {
  captureId: string;
  chunkCount: number;
  mimeType: string; // typically audio/webm;codecs=opus
  durationMs: number; // captured audio; excludes gaps between tracks
  startedAt: number;
  endedAt: number;
}
```

The content script forwards it as `RECORDING_COMPLETE` after pending writes
finish. `saveRecording` verifies ownership and finalizes the expected chunk count;
tab metadata was already attached before capture started. If capture is interrupted,
committed audio is preserved, but an unfinished container may need external repair
before playback. See [storage-and-export.md](storage-and-export.md).

## Strategy and E2E test-page map

Most capture paths have a dedicated fixture under `test-pages/`, exercised by the
Selenium suite (`test/e2e/capture.test.ts`). Useful when adding or debugging a
strategy:

| Test page                     | Exercises                                                   |
| ----------------------------- | ----------------------------------------------------------- |
| `01-audio-src-direct.html`    | Element strategy on a plain `<audio>`                       |
| `02-video-with-audio.html`    | Element strategy, audio-only rebuild (YouTube-bug guard)    |
| `03-mse-blob.html`            | Element strategy on a MediaSource-fed `<audio>`             |
| `06-webaudio-pure.html`       | Web Audio strategy (an `OscillatorNode`)                    |
| `07-shadow-dom.html`          | `play()` hook catching an element in a Shadow DOM root      |
| `08-iframe-same-origin.html`  | `play()` hook catching an element in a same-origin iframe   |
| `09-iframe-cross-origin.html` | Cross-origin frame reached via `all_frames` + routing       |
| `13-drm-fake.html`            | DRM/EME refusal (faked `mediaKeys`)                         |
| `14-detached-audio.html`      | Detached `new Audio()` (WhatsApp-style), never in DOM       |
| `15-arm-then-play.html`       | Arm before playback, then auto-capture on the next `play()` |
| `16-scripted.html`            | Blank page scripted by `test/e2e/playback.test.ts`          |

The **network strategy has no E2E fixture** — it is covered by
`NetworkRecorder.test.ts` (unit) only. See
[development.md](development.md#end-to-end-tests) for how the E2E harness drives
the rest.
