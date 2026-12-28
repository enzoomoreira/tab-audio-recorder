// Runs in MAIN world at document_start (declared in manifest with "world": "MAIN").
// Has no access to browser.* APIs. Communicates with the ISOLATED content script
// via window.postMessage.
//
// This is Strategy 1 (element capture). Patching HTMLMediaElement.prototype.play
// in the MAIN world lets us track EVERY media element the page plays -- including
// detached `new Audio()` elements that are never inserted into the DOM (e.g.
// WhatsApp Web voice messages) and elements inside closed shadow roots, neither
// of which a DOM scan from the ISOLATED world can reach.
import { createLogger, setVerbose } from '../shared/Logger';
import { onPageCommand, PageCapture } from './PageCapture';

(() => {
  type Flag = { __tabAudioRecorderMediaHookLoaded?: boolean };
  if ((window as unknown as Flag).__tabAudioRecorderMediaHookLoaded) return;
  (window as unknown as Flag).__tabAudioRecorderMediaHookLoaded = true;

  const logger = createLogger('MediaElementHook');

  // Most-recently-played media elements (attached or detached), most recent last.
  // Capped so a long-lived page creating many elements cannot grow this unbounded
  // (holding the references would also pin detached elements against GC).
  const MAX_TRACKED = 16;
  const tracked: HTMLMediaElement[] = [];
  const observed = new WeakSet<HTMLMediaElement>();

  const capture = new PageCapture('EL_', releaseElement);
  // The element being recorded and its captured stream.
  let source: { el: HTMLMediaElement; stream: MediaStream } | null = null;
  // Arm state: capture when a tracked element starts playing without being muted.
  let armed = false;
  let armBitrate = 128_000;
  let starting = false;
  let generation = 0;

  function remember(el: HTMLMediaElement): void {
    if (!observed.has(el)) {
      observed.add(el);
      const onPlaybackChange = (): void => observePlayback(el);
      el.addEventListener('playing', onPlaybackChange);
      el.addEventListener('volumechange', onPlaybackChange);
      el.addEventListener('pause', () => {
        const next = el === source?.el ? pickElement() : null;
        if (next) followElement(next);
      });
    }
    const at = tracked.indexOf(el);
    if (at !== -1) tracked.splice(at, 1);
    tracked.push(el);
    if (tracked.length > MAX_TRACKED) tracked.shift();
  }

  function observePlayback(el: HTMLMediaElement): void {
    remember(el);
    if (!isPlaying(el)) return;
    if (armed) {
      armed = false;
      void handleArmedStart(el, armBitrate);
    } else if (capture.recorder && source && source.el !== el && source.el.paused) {
      followElement(el);
    }
  }

  /** Players that use one element per track: keep recording on the one now playing. */
  function followElement(el: HTMLMediaElement): void {
    try {
      useElement(el);
    } catch (error) {
      capture.fail(describeError(error));
    }
  }

  // Native controls and autoplay do not call the JavaScript play() wrapper.
  document.addEventListener(
    'play',
    (event) => {
      if (event.target instanceof HTMLMediaElement) observePlayback(event.target);
    },
    true,
  );

  // Patch play() before any page script runs (document_start guarantees this),
  // so detached elements get listeners before playback starts. The playing and
  // volumechange events trigger armed capture once playback is not muted.
  type PlayFn = (this: HTMLMediaElement) => Promise<void>;
  const OrigPlay = HTMLMediaElement.prototype.play as PlayFn;
  const wrappedPlay: PlayFn = function (this: HTMLMediaElement) {
    try {
      observePlayback(this);
    } catch {
      // Tracking and arming must never break the page's own playback.
    }
    return OrigPlay.call(this);
  };
  (HTMLMediaElement.prototype as unknown as { play: PlayFn }).play = wrappedPlay;

  function isPlaying(el: HTMLMediaElement): boolean {
    return !el.paused && !el.muted && el.volume > 0 && el.readyState >= 2;
  }

  function describeElement(el: HTMLMediaElement): Record<string, unknown> {
    return {
      tag: el.tagName,
      connected: el.isConnected,
      paused: el.paused,
      ended: el.ended,
      muted: el.muted,
      volume: el.volume,
      readyState: el.readyState,
      currentTime: el.currentTime,
      duration: el.duration,
      loop: el.loop,
      source: (el.currentSrc || el.src).slice(0, 160),
    };
  }

  function describeError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  function pickElement(): HTMLMediaElement | null {
    // Recheck eligibility at capture time; a prior probe may now be stale.
    const playing = tracked.filter(isPlaying);
    const playingVideo = playing.find((e) => e.tagName === 'VIDEO');
    if (playingVideo) return playingVideo;
    return playing.at(-1) ?? null;
  }

  type WithCapture = { captureStream?: () => MediaStream; mozCaptureStream?: () => MediaStream };
  function captureFrom(el: HTMLMediaElement): MediaStream {
    const c = el as unknown as WithCapture;
    if (typeof c.captureStream === 'function') return c.captureStream();
    if (typeof c.mozCaptureStream === 'function') return c.mozCaptureStream();
    throw new Error('captureStream not available on this element');
  }

  // captureStream() at the instant playback starts can return a stream whose
  // audio track has not been added yet (element readyState 0). Wait briefly.
  function waitForAudioTrack(stream: MediaStream, timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      if (stream.getAudioTracks().length > 0) {
        resolve();
        return;
      }
      const done = (): void => {
        clearTimeout(timer);
        stream.removeEventListener('addtrack', onAdd);
        resolve();
      };
      const onAdd = (e: MediaStreamTrackEvent): void => {
        if (e.track.kind === 'audio') done();
      };
      const timer = setTimeout(done, timeoutMs);
      stream.addEventListener('addtrack', onAdd);
    });
  }

  function releaseElement(): void {
    const previous = source;
    source = null;
    previous?.stream.getTracks().forEach((track) => track.stop());
  }

  /** Records `el` from now on, including the tracks of sources it loads later. */
  function useElement(el: HTMLMediaElement): void {
    const recorder = capture.recorder!;
    const previousTracks = source?.stream.getAudioTracks() ?? [];
    releaseElement();
    const stream = captureFrom(el);
    source = { el, stream };
    logger.debug('Capture target', JSON.stringify(describeElement(el)));
    // Only audio tracks: MediaRecorder rejects video under an audio MIME type.
    for (const track of stream.getAudioTracks()) recorder.add(track);
    for (const track of previousTracks) recorder.remove(track);
    stream.addEventListener('addtrack', (event) => {
      if (event.track.kind !== 'audio' || source?.stream !== stream) return;
      try {
        recorder.add(event.track);
      } catch (error) {
        capture.fail(describeError(error));
      }
    });
  }

  // Sets up and starts a recorder over `el`'s captured audio. Shared by the
  // explicit start path (handleStart) and the armed auto-start path
  // (handleArmedStart). Returns the outcome; the caller sends the matching reply.
  async function beginCapture(
    el: HTMLMediaElement,
    bitrate: number,
    id: string,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    // EME/DRM-protected playback yields a silent capture stream in Firefox.
    // Surface this up-front instead of recording silence.
    if ((el as unknown as { mediaKeys?: unknown }).mediaKeys != null) {
      return { ok: false, error: 'DRM/EME content cannot be captured (Firefox security policy)' };
    }
    starting = true;
    const attempt = generation;
    try {
      capture.begin(id, bitrate);
      useElement(el);
      const { stream } = source!;
      await waitForAudioTrack(stream, 3000);
      if (attempt !== generation) return { ok: false, error: 'Capture cancelled' };
      if (stream.getAudioTracks().length === 0) {
        capture.abort();
        return { ok: false, error: 'Media element has no audio tracks' };
      }
      return { ok: true };
    } catch (err) {
      capture.abort();
      return { ok: false, error: describeError(err) };
    } finally {
      if (attempt === generation) starting = false;
    }
  }

  async function handleStart(bitrate: number, id: string): Promise<void> {
    if (capture.recorder || starting) {
      capture.reply('STARTED', { captureId: id, ok: false, error: 'Already recording' });
      return;
    }
    const el = pickElement();
    if (!el) {
      capture.reply('STARTED', {
        captureId: id,
        ok: false,
        error: 'No media element found on this page',
      });
      return;
    }
    capture.reply('STARTED', { captureId: id, ...(await beginCapture(el, bitrate, id)) });
  }

  // Auto-start triggered by eligible playback while armed. Captures the exact
  // element that the user played (no pickElement heuristic needed). The reply is
  // spontaneous (not awaited by the ISOLATED driver), so it routes through the
  // EL_ARM_FIRED passive listener there.
  async function handleArmedStart(el: HTMLMediaElement, bitrate: number): Promise<void> {
    const id = capture.captureId;
    if (capture.recorder || starting) {
      capture.reply('ARM_FIRED', { captureId: id, ok: false, error: 'Already recording' });
      return;
    }
    capture.reply('ARM_FIRED', { captureId: id, ...(await beginCapture(el, bitrate, id)) });
  }

  // Stop and discard an in-flight capture without producing a blob. Used when a
  // multi-frame arm race causes a losing frame to start a recording the
  // background has already superseded.
  function handleAbort(): void {
    generation++;
    starting = false;
    armed = false;
    capture.abort();
  }

  onPageCommand((command) => {
    if (typeof command.verboseLogging === 'boolean') setVerbose(command.verboseLogging);
    if (
      ['EL_STOP', 'EL_ABORT', 'EL_DISARM'].includes(command.type ?? '') &&
      command.captureId !== capture.captureId
    )
      return;
    if (command.type === 'EL_CHUNK_ACK') {
      capture.acknowledge(command);
    } else if (command.type === 'EL_PROBE') {
      logger.debug('Media probe', JSON.stringify(tracked.map(describeElement)));
      capture.reply('PROBE_RESULT', {
        found: tracked.length > 0,
        playing: tracked.some(isPlaying),
        playingSources: tracked.filter(isPlaying).map((el) => el.currentSrc),
      });
    } else if (command.type === 'EL_START') {
      void handleStart(command.bitrate ?? 128_000, command.captureId ?? '');
    } else if (command.type === 'EL_STOP') {
      void capture.stop();
    } else if (command.type === 'EL_ARM') {
      capture.captureId = command.captureId ?? '';
      armed = true;
      armBitrate = command.bitrate ?? 128_000;
    } else if (command.type === 'EL_DISARM') {
      armed = false;
      if (starting) handleAbort();
    } else if (command.type === 'EL_ABORT') {
      handleAbort();
    }
  });
})();
