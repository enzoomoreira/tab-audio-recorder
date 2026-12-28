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
import { captureElement } from '../shared/StreamRecorder';
import { onPageCommand, PageCapture } from './PageCapture';
import type { PlaybackSnapshot } from '../types';

(() => {
  type Flag = { __tabAudioRecorderMediaHookLoaded?: boolean };
  if ((window as unknown as Flag).__tabAudioRecorderMediaHookLoaded) return;
  (window as unknown as Flag).__tabAudioRecorderMediaHookLoaded = true;

  const logger = createLogger('MediaElementHook');

  // Most-recently-played media elements (attached or detached), most recent last.
  // Past the cap the oldest paused one is dropped, so a long-lived page creating
  // many elements cannot pin them all against GC. A dropped element that plays
  // again is tracked again.
  const MAX_TRACKED = 16;
  const tracked: HTMLMediaElement[] = [];
  const observed = new WeakSet<HTMLMediaElement>();

  const capture = new PageCapture('EL_', releaseElement);
  // The element being recorded and its captured stream.
  let source: { el: HTMLMediaElement; stream: MediaStream; detach: () => void } | null = null;
  // The element a background mirror is replaying, and the timer reporting it.
  let followed: { el: HTMLMediaElement; timer: ReturnType<typeof setInterval> } | null = null;
  // Arm state: capture when a tracked element starts playing without being muted.
  let armed = false;
  let armBitrate = 128_000;
  let starting = false;
  let generation = 0;

  function observe(el: HTMLMediaElement): void {
    if (observed.has(el)) return;
    observed.add(el);
    const onPlaybackChange = (): void => observePlayback(el);
    el.addEventListener('playing', onPlaybackChange);
    el.addEventListener('volumechange', onPlaybackChange);
    el.addEventListener('pause', () => {
      const next = el === (followed ?? source)?.el ? pickElement() : null;
      if (next) switchTo(next);
    });
    for (const type of ['loadstart', 'playing', 'waiting', 'pause', 'seeked', 'ratechange']) {
      el.addEventListener(type, () => {
        if (followed?.el === el) reportFollowed();
      });
    }
  }

  function remember(el: HTMLMediaElement): void {
    observe(el);
    const at = tracked.indexOf(el);
    if (at !== -1) tracked.splice(at, 1);
    tracked.push(el);
    if (tracked.length > MAX_TRACKED) {
      const oldest = tracked.findIndex((other) => other.paused);
      if (oldest !== -1) tracked.splice(oldest, 1);
    }
  }

  function observePlayback(el: HTMLMediaElement): void {
    remember(el);
    if (!isPlaying(el)) return;
    if (armed) {
      armed = false;
      void handleArmedStart(el, armBitrate);
      return;
    }
    const current = (followed ?? source)?.el;
    if (current && current !== el && current.paused) switchTo(el);
  }

  /** Players that use one element per track: keep recording on the one now playing. */
  function switchTo(el: HTMLMediaElement): void {
    try {
      if (followed) followed.el = el;
      else useElement(el);
    } catch (error) {
      capture.fail(describeError(error));
    }
  }

  // Native controls and autoplay do not call the JavaScript play() wrapper.
  function listenForPlayback(root: Document | ShadowRoot): void {
    root.addEventListener(
      'play',
      (event) => {
        if (event.target instanceof HTMLMediaElement) observePlayback(event.target);
      },
      true,
    );
  }
  listenForPlayback(document);
  // On install or update the hook loads into pages that may already be playing.
  document.querySelectorAll<HTMLMediaElement>('audio, video').forEach(observePlayback);

  // Media events do not leave the shadow root they happen in.
  type AttachFn = (this: Element, init: ShadowRootInit) => ShadowRoot;
  const origAttachShadow = Element.prototype.attachShadow as AttachFn;
  const attachShadow: AttachFn = function (this: Element, init: ShadowRootInit) {
    const root = origAttachShadow.call(this, init);
    listenForPlayback(root);
    return root;
  };
  Element.prototype.attachShadow = attachShadow;

  // An element outside the document can also start without play(), by autoplay.
  const autoplay = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'autoplay')!;
  Object.defineProperty(HTMLMediaElement.prototype, 'autoplay', {
    ...autoplay,
    set(this: HTMLMediaElement, value: boolean) {
      autoplay.set!.call(this, value);
      observe(this);
    },
  });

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
    // Only videos report mozHasAudio; it is false for one without an audio track.
    const silent = (el as HTMLMediaElement & { mozHasAudio?: boolean }).mozHasAudio === false;
    return !el.paused && !el.muted && el.volume > 0 && el.readyState >= 2 && !silent;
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
    source?.detach();
    source = null;
  }

  /** Records `el` from now on, including the tracks of sources it loads later. */
  function useElement(el: HTMLMediaElement): void {
    const previous = source;
    const stream = captureElement(el);
    source = { el, stream, detach: capture.recorder!.attach(stream) };
    previous?.detach();
    logger.debug('Capture target', JSON.stringify(describeElement(el)));
  }

  function snapshot(el: HTMLMediaElement): PlaybackSnapshot {
    return {
      src: el.currentSrc,
      currentTime: el.currentTime,
      playbackRate: el.playbackRate,
      playing: !el.paused && !el.ended && el.readyState >= 3,
      live: el.duration === Infinity,
    };
  }

  function reportFollowed(): void {
    if (followed) capture.reply('SNAPSHOT', { snapshot: snapshot(followed.el) });
  }

  /** Report what plays, so the background can replay media this page cannot read. */
  function follow(id: string): void {
    const el = pickElement();
    if (!el) {
      capture.reply('FOLLOWED', { captureId: id, ok: false, error: 'Playback stopped' });
      return;
    }
    unfollow();
    capture.captureId = id;
    followed = { el, timer: setInterval(reportFollowed, 1000) };
    capture.reply('FOLLOWED', { ok: true, snapshot: snapshot(el) });
  }

  function unfollow(): void {
    clearInterval(followed?.timer);
    followed = null;
  }

  // Sets up and starts a recorder over `el`'s captured audio. Shared by the
  // explicit start path (handleStart) and the armed auto-start path
  // (handleArmedStart). Returns the outcome; the caller sends the matching reply.
  async function beginCapture(
    el: HTMLMediaElement,
    bitrate: number,
    id: string,
  ): Promise<{ ok: true } | { ok: false; error: string; crossOrigin?: boolean }> {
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
      const crossOrigin = err instanceof DOMException && err.name === 'SecurityError';
      return { ok: false, error: describeError(err), crossOrigin };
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
      capture.reply('PROBE_RESULT', { playing: tracked.some(isPlaying) });
    } else if (command.type === 'EL_START') {
      void handleStart(command.bitrate ?? 128_000, command.captureId ?? '');
    } else if (command.type === 'EL_STOP') {
      void capture.stop();
    } else if (command.type === 'EL_FOLLOW') {
      follow(command.captureId ?? '');
    } else if (command.type === 'EL_UNFOLLOW') {
      unfollow();
    } else if (command.type === 'EL_ARM') {
      capture.captureId = command.captureId ?? '';
      armed = true;
      armBitrate = command.bitrate ?? 128_000;
      // Playback may have started between the background's probe and this command.
      const playing = pickElement();
      if (playing) observePlayback(playing);
    } else if (command.type === 'EL_DISARM') {
      armed = false;
      if (starting) handleAbort();
    } else if (command.type === 'EL_ABORT') {
      handleAbort();
    }
  });
})();
