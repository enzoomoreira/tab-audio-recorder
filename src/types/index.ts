// === Core domain model ===

export interface RecordingMetadata {
  id: string;
  sourceUrl: string;
  sourceHost: string;
  sourceTitle: string;
  mimeType: string;
  durationMs: number;
  sizeBytes: number;
  startedAt: number;
  endedAt: number;
  status?: 'recording' | 'complete' | 'interrupted';
  nextSequence?: number;
  ownerTabId?: number;
  ownerFrameId?: number;
}

export interface Recording {
  metadata: RecordingMetadata;
  blob: Blob;
}

// === Repository ===

export interface RecordingFilter {
  host?: string;
  dateFrom?: number;
  dateTo?: number;
}

export type SortField = 'startedAt' | 'durationMs' | 'sizeBytes';
export type SortDirection = 'asc' | 'desc';

export interface SortOptions {
  field: SortField;
  direction: SortDirection;
}

export interface IRepository {
  getMetadataById(id: string): Promise<RecordingMetadata | null>;
  list(filter?: RecordingFilter, sort?: SortOptions): Promise<RecordingMetadata[]>;
  deleteById(id: string): Promise<void>;
  getBlobById(id: string): Promise<Blob | null>;
  getById(id: string): Promise<Recording | null>;
}

// === Media capture ===

export interface CaptureTiming {
  startedAt: number;
  endedAt: number;
  /** Audio in the file; shorter than endedAt - startedAt when capture paused between sources. */
  durationMs: number;
}

export interface CaptureResult extends CaptureTiming {
  captureId: string;
  chunkCount: number;
  mimeType: string;
}

/** What a page's media element is playing, for the background to replay. */
export interface PlaybackSnapshot {
  src: string;
  currentTime: number;
  playbackRate: number;
  playing: boolean;
  live: boolean;
}

// Shared interface for every content-side capture strategy (element capture,
// background mirror, Web Audio tap).
export interface IRecorder {
  onError: ((reason: string) => void) | null;
  start(bitrate: number, captureId: string): Promise<void>;
  /** Discard an in-flight capture without producing a recording. */
  abort(): void;
  stop(): Promise<CaptureResult>;
  isRecording(): boolean;
}

// === Message bus ===
// All messages typed as discriminated unions so listeners can narrow with type guards.

// Background -> Content
export type BgToContentMessage =
  | { type: 'CHECK_MEDIA' }
  | { type: 'START_CAPTURE'; payload: { bitrate: number; captureId: string } }
  | { type: 'START_MIRROR_CAPTURE'; payload: { bitrate: number; captureId: string } }
  | { type: 'START_WEBAUDIO_CAPTURE'; payload: { bitrate: number; captureId: string } }
  | { type: 'STOP_CAPTURE'; payload: { captureId: string } }
  // Arm the element hook to auto-capture the next media element that plays.
  | { type: 'ARM_CAPTURE'; payload: { bitrate: number; captureId: string } }
  | { type: 'DISARM_CAPTURE'; payload: { captureId: string } }
  // Discard an armed capture that already started in a losing frame (multi-frame race).
  | { type: 'ABORT_CAPTURE'; payload: { captureId: string } };

// Content -> Background (proactive, not a reply)
export type ContentToBgMessage =
  | {
      type: 'CAPTURE_CHUNK';
      payload: { captureId: string; sequence: number; blob: Blob } & CaptureTiming;
    }
  | {
      type: 'MIRROR_START';
      payload: { captureId: string; bitrate: number; snapshot: PlaybackSnapshot };
    }
  | { type: 'MIRROR_SYNC'; payload: { captureId: string; snapshot: PlaybackSnapshot } }
  | { type: 'MIRROR_STOP'; payload: { captureId: string } }
  | { type: 'MIRROR_ABORT'; payload: { captureId: string } }
  | { type: 'RECORDING_COMPLETE'; payload: CaptureResult }
  | { type: 'RECORDING_ERROR'; payload: { reason: string; captureId: string } }
  // An armed frame auto-started capture when its media element played.
  | { type: 'ARMED_STARTED'; payload: { captureId: string } };

// The unified app page (sidebar SPA) has two sections; opening it deep-links to one.
export type AppSection = 'recordings' | 'settings';

// Popup -> Background (request/response)
export type PopupToBgMessage =
  | { type: 'GET_TAB_STATE'; payload: { tabId: number } }
  | { type: 'TOGGLE_RECORDING'; payload: { tabId: number } }
  | { type: 'OPEN_APP'; payload: { section: AppSection } };

// App page -> Background (request/response)
export type AppToBgMessage =
  | { type: 'LIST_RECORDINGS'; payload: { filter?: RecordingFilter; sort?: SortOptions } }
  | { type: 'DELETE_RECORDING'; payload: { id: string } }
  | { type: 'GET_BLOB'; payload: { id: string } }
  | { type: 'EXPORT_RECORDING'; payload: { id: string } };

// Test bridge -> Background (E2E builds only; stripped from production)
export type TestBridgeMessage =
  | { type: 'TEST_START_RECORDING' }
  | { type: 'TEST_STOP_RECORDING' }
  | { type: 'TEST_ARM_RECORDING' }
  | { type: 'TEST_GET_LOGS' };

// Everything the background's runtime.onMessage listener can receive.
export type InboundMessage =
  | PopupToBgMessage
  | AppToBgMessage
  | ContentToBgMessage
  | TestBridgeMessage;

export type TabRecordingState = 'idle' | 'armed' | 'recording' | 'processing';

// `armable` marks a start failure that happened only because nothing is playing
// yet (no media element or AudioContext) -- the toggle then arms instead of
// surfacing an error. DRM and comms failures are NOT armable. `crossOrigin` marks
// media the page may not read, which the mirror strategy can record.
export type ActionResult =
  | { ok: true }
  | { ok: false; error: string; armable?: boolean; crossOrigin?: boolean };

// === Export ===
// Original preserves the captured container; WAV/MP3 require conversion.
export type ExportFormat = 'original' | 'wav' | 'mp3';
