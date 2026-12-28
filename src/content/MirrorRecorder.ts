import { createLogger } from '../shared/Logger';
import { onPageMessage, postToPage, waitForReply } from './pageBridge';
import type { ActionResult, CaptureResult, IRecorder, PlaybackSnapshot } from '../types';

const logger = createLogger('MirrorRecorder');

/**
 * Records media served by another site without CORS, which the page may play but
 * not read. The background may read it, so it replays the same source muted and
 * records that copy (see background/MirrorPlayer.ts); this class keeps the copy
 * in step with what the page plays.
 */
export class MirrorRecorder implements IRecorder {
  private captureId: string | null = null;
  private stopListening: (() => void) | null = null;

  onError: ((reason: string) => void) | null = null;

  async start(bitrate: number, captureId: string): Promise<void> {
    this.captureId = captureId;
    try {
      const followed = waitForReply<
        { ok: true; snapshot: PlaybackSnapshot } | { ok: false; error: string }
      >('EL_FOLLOWED', 1000, captureId);
      postToPage({ type: 'EL_FOLLOW', captureId });
      const reply = await followed;
      if (!reply.ok) throw new Error(reply.error);
      this.stopListening = onPageMessage<{
        type?: string;
        captureId: string;
        snapshot: PlaybackSnapshot;
      }>('EL_SNAPSHOT', (data) => {
        if (data.captureId === this.captureId) void this.sync(data.snapshot);
      });
      const started: ActionResult = await browser.runtime.sendMessage({
        type: 'MIRROR_START',
        payload: { captureId, bitrate, snapshot: reply.snapshot },
      });
      if (!started.ok) throw new Error(started.error);
    } catch (error) {
      this.release();
      throw error;
    }
    logger.info('Mirror capture started, bitrate:', bitrate);
  }

  private async sync(snapshot: PlaybackSnapshot): Promise<void> {
    const captureId = this.captureId;
    const result: ActionResult = await browser.runtime.sendMessage({
      type: 'MIRROR_SYNC',
      payload: { captureId, snapshot },
    });
    if (result.ok || captureId !== this.captureId) return;
    this.release();
    this.onError?.(result.error);
  }

  async stop(): Promise<CaptureResult> {
    if (!this.captureId) throw new Error('Not recording');
    const captureId = this.captureId;
    this.release();
    const result: CaptureResult | { error: string } = await browser.runtime.sendMessage({
      type: 'MIRROR_STOP',
      payload: { captureId },
    });
    if ('error' in result) throw new Error(result.error);
    return result;
  }

  abort(): void {
    if (!this.captureId) return;
    void browser.runtime.sendMessage({
      type: 'MIRROR_ABORT',
      payload: { captureId: this.captureId },
    });
    this.release();
  }

  isRecording(): boolean {
    return this.captureId !== null;
  }

  private release(): void {
    this.stopListening?.();
    this.stopListening = null;
    this.captureId = null;
    postToPage({ type: 'EL_UNFOLLOW' });
  }
}
