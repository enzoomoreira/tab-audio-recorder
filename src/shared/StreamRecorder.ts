const MIME_TYPE = 'audio/webm;codecs=opus';

/** The audio and video an element plays, as live tracks. */
export function captureElement(el: HTMLMediaElement): MediaStream {
  type WithCapture = { captureStream?: () => MediaStream; mozCaptureStream?: () => MediaStream };
  const c = el as unknown as WithCapture;
  if (typeof c.captureStream === 'function') return c.captureStream();
  if (typeof c.mozCaptureStream === 'function') return c.mozCaptureStream();
  throw new Error('captureStream not available on this element');
}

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
    private readonly onError: (reason: string) => void,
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
      this.onError(`MediaRecorder error: ${error?.message ?? 'unknown'}`);
    };
  }

  get durationMs(): number {
    return this.recordedMs + (this.resumedAt === null ? 0 : Date.now() - this.resumedAt);
  }

  /**
   * Records the stream's audio tracks, including those added later; returns a
   * detach function. Throws a SecurityError for media this document may not read.
   */
  attach(stream: MediaStream): () => void {
    const onAdd = (event: MediaStreamTrackEvent): void => {
      if (event.track.kind !== 'audio') return;
      try {
        this.add(event.track);
      } catch {
        this.onError(
          'The next track comes from another site. Start a new recording to capture it.',
        );
      }
    };
    for (const track of stream.getAudioTracks()) this.add(track);
    stream.addEventListener('addtrack', onAdd);
    return (): void => {
      stream.removeEventListener('addtrack', onAdd);
      for (const track of stream.getTracks()) {
        this.remove(track);
        track.stop();
      }
    };
  }

  private add(track: MediaStreamTrack): void {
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

  private remove(track: MediaStreamTrack): void {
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
