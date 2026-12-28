import { captureElement, StreamRecorder } from '../shared/StreamRecorder';
import { createLogger } from '../shared/Logger';
import { appendCapture } from './RecordingsService';
import type { ActionResult, CaptureResult, PlaybackSnapshot } from '../types';

const logger = createLogger('MirrorPlayer');
const START_TIMEOUT_MS = 10_000;
// Smaller differences are normal buffering; correcting them would add audible jumps.
const MAX_DRIFT_SEC = 1;

/**
 * Plays a muted copy of media a page cannot read and records it. Extension pages
 * may read any site covered by host permissions, so the copy is loaded in CORS
 * mode and the recorder accepts it.
 */
class MirrorPlayer {
  private readonly audio = new Audio();
  private readonly recorder: StreamRecorder;
  private readonly detach: () => void;
  private src = '';
  private chunkCount = 0;
  private writes: Promise<void> = Promise.resolve();
  failure: string | null = null;

  constructor(
    private readonly tabId: number,
    private readonly frameId: number,
    private readonly captureId: string,
    bitrate: number,
  ) {
    this.audio.crossOrigin = 'use-credentials';
    this.audio.muted = true;
    this.audio.addEventListener('error', () => {
      this.fail(
        `Could not load this audio outside the page: ${this.audio.error?.message ?? 'unknown error'}`,
      );
    });
    this.recorder = new StreamRecorder(
      bitrate,
      (blob, durationMs): void => this.save(blob, durationMs),
      (reason): void => this.fail(reason),
    );
    this.detach = this.recorder.attach(captureElement(this.audio));
  }

  async start(snapshot: PlaybackSnapshot): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('The audio source did not start playing in time'));
      }, START_TIMEOUT_MS);
      const settle = (): void => {
        clearTimeout(timer);
        if (this.failure) reject(new Error(this.failure));
        else resolve();
      };
      this.audio.addEventListener('playing', settle, { once: true });
      this.audio.addEventListener('error', settle, { once: true });
      this.sync(snapshot);
    });
  }

  sync({ src, currentTime, playbackRate, playing, live }: PlaybackSnapshot): void {
    if (src !== this.src) {
      this.src = src;
      this.audio.src = src;
    }
    this.audio.playbackRate = playbackRate;
    if (!live && Math.abs(this.audio.currentTime - currentTime) > MAX_DRIFT_SEC) {
      this.audio.currentTime = currentTime;
    }
    // Loading another source rejects the pending play(); load failures reach the
    // error listener.
    if (playing) this.audio.play().catch(() => undefined);
    else this.audio.pause();
  }

  async stop(): Promise<CaptureResult> {
    await this.recorder.stop();
    await this.writes;
    this.release();
    if (this.failure) throw new Error(this.failure);
    const { mimeType, startedAt, durationMs } = this.recorder;
    return {
      captureId: this.captureId,
      chunkCount: this.chunkCount,
      mimeType,
      startedAt,
      endedAt: Date.now(),
      durationMs,
    };
  }

  abort(): void {
    this.recorder.abort();
    this.release();
  }

  private fail(reason: string): void {
    if (this.failure) return;
    logger.error('Mirror capture failed:', reason);
    this.failure = reason;
    this.abort();
  }

  private release(): void {
    this.detach();
    this.audio.pause();
  }

  private save(blob: Blob, durationMs: number): void {
    const chunk = {
      captureId: this.captureId,
      sequence: this.chunkCount++,
      blob,
      startedAt: this.recorder.startedAt,
      endedAt: Date.now(),
      durationMs,
    };
    this.writes = this.writes.then(async () => {
      if (this.failure) return;
      const result = await appendCapture(this.tabId, this.frameId, chunk);
      if (!result.ok) this.fail(result.error);
    });
  }
}

const mirrors = new Map<string, MirrorPlayer>();

export async function startMirror(
  tabId: number,
  frameId: number,
  captureId: string,
  bitrate: number,
  snapshot: PlaybackSnapshot,
): Promise<ActionResult> {
  const mirror = new MirrorPlayer(tabId, frameId, captureId, bitrate);
  mirrors.set(captureId, mirror);
  try {
    await mirror.start(snapshot);
    return { ok: true };
  } catch (error) {
    abortMirror(captureId);
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export function syncMirror(captureId: string, snapshot: PlaybackSnapshot): ActionResult {
  const mirror = mirrors.get(captureId);
  if (!mirror) return { ok: false, error: 'This recording session is no longer active.' };
  if (mirror.failure) {
    mirrors.delete(captureId);
    return { ok: false, error: mirror.failure };
  }
  mirror.sync(snapshot);
  return { ok: true };
}

export async function stopMirror(captureId: string): Promise<CaptureResult | { error: string }> {
  const mirror = mirrors.get(captureId);
  if (!mirror) return { error: 'This recording session is no longer active.' };
  mirrors.delete(captureId);
  if (mirror.failure) return { error: mirror.failure };
  try {
    return await mirror.stop();
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export function abortMirror(captureId: string): void {
  mirrors.get(captureId)?.abort();
  mirrors.delete(captureId);
}
