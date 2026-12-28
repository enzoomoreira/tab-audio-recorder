import { StreamRecorder } from '../shared/StreamRecorder';
import { TAG, TAG_PAGE, type HookPrefix } from './pageBridge';

const MAX_PENDING_BYTES = 8 * 1024 * 1024;
const MAX_PENDING_CHUNKS = 16;
const ACK_TIMEOUT_MS = 10_000;

/** Commands the ISOLATED content script posts to the MAIN-world hooks. */
export interface PageCommand {
  type?: string;
  bitrate?: number;
  captureId?: string;
  sequence?: number;
  ok?: boolean;
  error?: string;
  verboseLogging?: boolean;
}

export function onPageCommand(handler: (command: PageCommand) => void): void {
  window.addEventListener('message', (event) => {
    const data = event.data as (PageCommand & { source?: string }) | null;
    if (event.source === window && data?.source === TAG) handler(data);
  });
}

/**
 * MAIN-world side of one capture: owns the recorder, hands its chunks to the
 * content script and tracks their acknowledgments. Each hook has one instance;
 * `prefix` keeps the message types of the two hooks apart.
 */
export class PageCapture {
  captureId = '';
  recorder: StreamRecorder | null = null;
  private chunkCount = 0;
  private pendingBytes = 0;
  private stopping = false;
  private readonly pending = new Map<
    number,
    { size: number; timer: ReturnType<typeof setTimeout> }
  >();

  constructor(
    private readonly prefix: HookPrefix,
    private readonly onReleased: () => void,
  ) {}

  begin(captureId: string, bitrate: number, sampleRate?: number): StreamRecorder {
    this.captureId = captureId;
    this.chunkCount = 0;
    this.stopping = false;
    this.recorder = new StreamRecorder(
      bitrate,
      (blob, durationMs): void => this.emitChunk(blob, durationMs),
      (reason): void => this.fail(reason),
      sampleRate,
    );
    return this.recorder;
  }

  reply(type: string, payload: Record<string, unknown> = {}): void {
    window.postMessage(
      { source: TAG_PAGE, captureId: this.captureId, ...payload, type: this.prefix + type },
      window.location.origin,
    );
  }

  acknowledge(command: PageCommand): void {
    if (command.captureId !== this.captureId || command.sequence === undefined) return;
    const item = this.pending.get(command.sequence);
    if (!item) return;
    clearTimeout(item.timer);
    this.pending.delete(command.sequence);
    this.pendingBytes -= item.size;
    if (!command.ok) this.fail(command.error ?? 'Recording chunk could not be saved');
  }

  async stop(): Promise<void> {
    const recorder = this.recorder;
    if (!recorder) {
      this.reply('STOPPED', { ok: false, error: 'Not recording' });
      return;
    }
    this.stopping = true;
    await recorder.stop();
    // The final chunk may have failed the capture, which already replied.
    if (this.recorder !== recorder) return;
    this.release();
    this.reply('STOPPED', {
      ok: true,
      chunkCount: this.chunkCount,
      mimeType: recorder.mimeType,
      durationMs: recorder.durationMs,
      startedAt: recorder.startedAt,
      endedAt: Date.now(),
    });
  }

  fail(error: string): void {
    this.abort();
    this.reply(this.stopping ? 'STOPPED' : 'ERROR', { ok: false, error });
  }

  abort(): void {
    this.recorder?.abort();
    this.release();
  }

  private release(): void {
    this.recorder = null;
    for (const item of this.pending.values()) clearTimeout(item.timer);
    this.pending.clear();
    this.pendingBytes = 0;
    this.onReleased();
  }

  private emitChunk(blob: Blob, durationMs: number): void {
    if (
      this.pending.size >= MAX_PENDING_CHUNKS ||
      this.pendingBytes + blob.size > MAX_PENDING_BYTES
    ) {
      this.fail('Recording storage cannot keep up; capture stopped to preserve saved audio');
      return;
    }
    const sequence = this.chunkCount++;
    this.pendingBytes += blob.size;
    const timer = setTimeout(
      (): void => this.fail('Recording storage acknowledgment timed out'),
      ACK_TIMEOUT_MS,
    );
    this.pending.set(sequence, { size: blob.size, timer });
    this.reply('CHUNK', {
      sequence,
      blob,
      durationMs,
      startedAt: this.recorder!.startedAt,
      endedAt: Date.now(),
    });
  }
}
