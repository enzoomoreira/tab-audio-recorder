import { ChunkSink } from './ChunkSink';
import { createLogger } from '../shared/Logger';
import { onPageMessage, postToPage, waitForReply, type HookPrefix } from './pageBridge';
import type { IRecorder, CaptureResult } from '../types';

const logger = createLogger('PageRecorder');

/** The page plays media from another site that it is not allowed to read. */
export class CrossOriginError extends Error {}

/**
 * ISOLATED-world driver for one of the MAIN-world hooks: 'EL_' for MediaElementHook,
 * 'WA_' for AudioContextHook. What plays lives in the page world and is unreachable
 * from here, so detection and capture happen in the hook; this class speaks the
 * postMessage protocol (see pageBridge.ts) and stores the chunks.
 */
export class PageRecorder implements IRecorder {
  constructor(private readonly prefix: HookPrefix) {}

  private recording = false;
  private sink: ChunkSink | null = null;
  private disposeErrorListener: (() => void) | null = null;
  private disposeArmListener: (() => void) | null = null;

  // Invoked if the page-world recorder errors spontaneously mid-capture.
  onError: ((reason: string) => void) | null = null;
  // Invoked when an armed capture auto-starts (playback in the page triggered it)
  // or when that auto-start failed (e.g. DRM content).
  onArmFired: (() => void) | null = null;
  onArmFailed: ((reason: string, crossOrigin: boolean) => void) | null = null;

  private installErrorListener(): void {
    this.disposeErrorListener = onPageMessage<{ error?: string; captureId: string }>(
      `${this.prefix}ERROR`,
      (data) => {
        if (data.captureId !== this.sink?.captureId) return;
        this.recording = false;
        this.sink?.dispose();
        this.sink = null;
        this.removeErrorListener();
        this.onError?.(data.error ?? 'Page capture error');
      },
    );
  }

  private removeErrorListener(): void {
    this.disposeErrorListener?.();
    this.disposeErrorListener = null;
  }

  // Listens for the spontaneous ARM_FIRED the hook sends when playback becomes
  // eligible for capture. On success it transitions to recording (and an
  // error listener is installed, mirroring start()); on failure it reports back.
  private installArmListener(): void {
    this.disposeArmListener = onPageMessage<{
      ok?: boolean;
      error?: string;
      crossOrigin?: boolean;
      captureId: string;
    }>(`${this.prefix}ARM_FIRED`, (data) => {
      if (data.captureId !== this.sink?.captureId) return;
      this.removeArmListener();
      if (data.ok) {
        this.recording = true;
        this.installErrorListener();
        this.onArmFired?.();
      } else {
        this.sink?.dispose();
        this.sink = null;
        this.onArmFailed?.(data.error ?? 'Armed capture failed', data.crossOrigin === true);
      }
    });
  }

  private removeArmListener(): void {
    this.disposeArmListener?.();
    this.disposeArmListener = null;
  }

  /** Whether something capturable is playing in this frame now. */
  async probe(): Promise<boolean> {
    postToPage({ type: `${this.prefix}PROBE` });
    try {
      const reply = await waitForReply<{ playing: boolean }>(`${this.prefix}PROBE_RESULT`, 1000);
      return reply.playing;
    } catch {
      return false;
    }
  }

  /** Arm the hook to capture as soon as something eligible plays. */
  arm(bitrate: number, captureId: string): void {
    this.sink?.dispose();
    this.sink = new ChunkSink(captureId);
    this.sink.listen(this.prefix);
    this.installArmListener();
    postToPage({ type: `${this.prefix}ARM`, bitrate, captureId });
    logger.info('Page capture armed, bitrate:', bitrate);
  }

  /** Cancel a pending arm (nothing has played yet). */
  disarm(): void {
    const pending = this.disposeArmListener !== null;
    const captureId = this.sink?.captureId;
    this.removeArmListener();
    if (pending) {
      this.sink?.dispose();
      this.sink = null;
    }
    postToPage({ type: pending ? `${this.prefix}ABORT` : `${this.prefix}DISARM`, captureId });
    logger.info('Page capture disarmed');
  }

  /** Discard an in-flight capture without producing a recording (multi-frame race). */
  abort(): void {
    const captureId = this.sink?.captureId;
    this.recording = false;
    this.sink?.dispose();
    this.sink = null;
    this.removeArmListener();
    this.removeErrorListener();
    postToPage({ type: `${this.prefix}ABORT`, captureId });
    logger.info('Page capture aborted');
  }

  async start(bitrate: number, captureId: string): Promise<void> {
    this.sink?.dispose();
    this.sink = new ChunkSink(captureId);
    this.sink.listen(this.prefix);
    postToPage({ type: `${this.prefix}START`, bitrate, captureId });
    try {
      const reply = await waitForReply<{ ok: boolean; error?: string; crossOrigin?: boolean }>(
        `${this.prefix}STARTED`,
        10_000,
        captureId,
      );
      if (!reply.ok) {
        const error = reply.error ?? 'Failed to start capture';
        throw reply.crossOrigin ? new CrossOriginError(error) : new Error(error);
      }
    } catch (error) {
      this.abort();
      throw error;
    }
    this.recording = true;
    this.installErrorListener();
    logger.info('Page capture started, bitrate:', bitrate);
  }

  async stop(): Promise<CaptureResult> {
    if (!this.recording) throw new Error('Not recording');
    postToPage({ type: `${this.prefix}STOP`, captureId: this.sink?.captureId });
    type StopReply =
      | {
          ok: true;
          captureId: string;
          chunkCount: number;
          mimeType: string;
          durationMs: number;
          startedAt: number;
          endedAt: number;
        }
      | { ok: false; error: string };
    let reply: StopReply;
    try {
      reply = await waitForReply<StopReply>(`${this.prefix}STOPPED`, 10_000, this.sink?.captureId);
    } catch (error) {
      this.abort();
      throw error;
    } finally {
      this.recording = false;
      this.removeErrorListener();
    }
    if (!reply.ok) {
      this.abort();
      throw new Error(reply.error);
    }
    try {
      if (!this.sink || reply.captureId !== this.sink.captureId)
        throw new Error('Capture session mismatch');
      await this.sink.drain(reply.chunkCount);
    } finally {
      this.sink?.dispose();
      this.sink = null;
    }
    logger.info('Capture stopped, chunks:', reply.chunkCount);
    return {
      captureId: reply.captureId,
      chunkCount: reply.chunkCount,
      mimeType: reply.mimeType,
      durationMs: reply.durationMs,
      startedAt: reply.startedAt,
      endedAt: reply.endedAt,
    };
  }

  isRecording(): boolean {
    return this.recording;
  }
}
