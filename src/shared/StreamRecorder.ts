const MIME_TYPE = 'audio/webm;codecs=opus';

/**
 * Records a changing set of audio tracks into one continuous WebM file.
 *
 * MediaRecorder stops for good when its tracks end, which is what a player does
 * whenever it loads its next source. Recording a Web Audio destination instead
 * keeps one stable track; sources come and go behind it. While no source is live
 * the recorder is paused, so gaps between sources add no silence.
 */
export class StreamRecorder {
  readonly startedAt = Date.now();
  readonly mimeType = MIME_TYPE;
  private readonly context: AudioContext;
  private readonly destination: MediaStreamAudioDestinationNode;
  private readonly recorder: MediaRecorder;
  private readonly sources = new Map<MediaStreamTrack, () => void>();
  private recordedMs = 0;
  private resumedAt: number | null = null;

  constructor(
    bitrate: number,
    private readonly onChunk: (blob: Blob, durationMs: number) => void,
    onError: (reason: string) => void,
    sampleRate?: number,
  ) {
    this.context = sampleRate ? new AudioContext({ sampleRate }) : new AudioContext();
    this.destination = this.context.createMediaStreamDestination();
    this.recorder = new MediaRecorder(this.destination.stream, {
      mimeType: MIME_TYPE,
      audioBitsPerSecond: bitrate,
    });
    this.recorder.ondataavailable = (event): void => {
      if (event.data.size) this.onChunk(event.data, this.durationMs);
    };
    this.recorder.onerror = (event): void => {
      const error = (event as Event & { error?: DOMException }).error;
      onError(`MediaRecorder error: ${error?.message ?? 'unknown'}`);
    };
  }

  get durationMs(): number {
    return this.recordedMs + (this.resumedAt === null ? 0 : Date.now() - this.resumedAt);
  }

  /** Throws a SecurityError for media this document is not allowed to read. */
  add(track: MediaStreamTrack): void {
    if (this.sources.has(track)) return;
    const stream = new MediaStream([track]);
    // Web Audio turns unreadable cross-origin media into silence without an
    // error; MediaRecorder rejects it, so let it check the track first.
    const check = new MediaRecorder(stream);
    check.start();
    check.stop();

    const node = this.context.createMediaStreamSource(stream);
    node.connect(this.destination);
    const onEnded = (): void => this.remove(track);
    track.addEventListener('ended', onEnded);
    this.sources.set(track, (): void => {
      track.removeEventListener('ended', onEnded);
      node.disconnect();
    });
    if (this.resumedAt !== null) return;
    this.resumedAt = Date.now();
    if (this.recorder.state === 'paused') this.recorder.resume();
    else this.recorder.start(1000);
  }

  remove(track: MediaStreamTrack): void {
    this.sources.get(track)?.();
    if (!this.sources.delete(track) || this.sources.size > 0) return;
    this.recorder.requestData();
    this.holdDuration();
    this.recorder.pause();
  }

  /** Delivers the last chunk, then resolves. */
  stop(): Promise<void> {
    this.holdDuration();
    return new Promise((resolve) => {
      this.recorder.onstop = (): void => {
        this.release();
        resolve();
      };
      this.recorder.stop();
    });
  }

  abort(): void {
    this.recorder.ondataavailable = null;
    this.recorder.onerror = null;
    if (this.recorder.state !== 'inactive') this.recorder.stop();
    this.release();
  }

  private holdDuration(): void {
    this.recordedMs = this.durationMs;
    this.resumedAt = null;
  }

  private release(): void {
    for (const disconnect of this.sources.values()) disconnect();
    this.sources.clear();
    void this.context.close();
  }
}
