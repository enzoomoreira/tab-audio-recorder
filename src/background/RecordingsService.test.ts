// @vitest-environment node
// RecordingsService owns the IndexedDB layer (a module-level singleton) and the
// export pipeline. Each test resets modules and re-imports for isolation.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import type { Settings } from '../shared/Settings';
import type { CaptureResult } from '../types';

// Unit fixtures use PCM encoding directly; Firefox QA exercises the packaged worker.
vi.mock('../shared/EncodingWorker', async () => {
  const { encodeMp3, encodeWav } = await import('../shared/PcmEncoder');
  return {
    encodeInWorker: async (
      pcm: import('../shared/PcmEncoder').PcmAudio,
      format: 'wav' | 'mp3',
      kbps: number,
    ): Promise<Uint8Array<ArrayBuffer>> =>
      format === 'wav' ? encodeWav(pcm) : encodeMp3(pcm, kbps),
  };
});

type DownloadFn = (opts: {
  url: string;
  filename: string;
  conflictAction?: string;
}) => Promise<number | undefined>;

interface ServiceStubs {
  settings?: Partial<Settings>;
  download?: DownloadFn;
}

// The export pipeline decodes the blob through Web Audio before re-encoding.
// Node has no AudioContext, so stand in a decoder that yields a short mono buffer.
class FakeAudioContext {
  sampleRate: number;
  constructor(opts?: { sampleRate?: number }) {
    this.sampleRate = opts?.sampleRate ?? 48000;
  }
  decodeAudioData(): Promise<{
    numberOfChannels: number;
    sampleRate: number;
    length: number;
    getChannelData: () => Float32Array;
  }> {
    const length = 4608;
    return Promise.resolve({
      numberOfChannels: 1,
      sampleRate: this.sampleRate,
      length,
      getChannelData: () => new Float32Array(length),
    });
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
}

async function loadService(stubs: ServiceStubs = {}) {
  vi.resetModules();
  (globalThis as { indexedDB: unknown }).indexedDB = new IDBFactory();
  (globalThis as { IDBKeyRange: unknown }).IDBKeyRange = IDBKeyRange;
  (globalThis as { AudioContext: unknown }).AudioContext = FakeAudioContext;
  // Node lacks object-URL APIs that the export pipeline uses.
  (
    globalThis as { URL: { createObjectURL: unknown; revokeObjectURL: unknown } }
  ).URL.createObjectURL = () => 'blob:fake';
  (
    globalThis as { URL: { createObjectURL: unknown; revokeObjectURL: unknown } }
  ).URL.revokeObjectURL = () => undefined;
  type DownloadListener = (delta: { id: number; state: { current: string } }) => void;
  const listeners = new Set<DownloadListener>();
  (globalThis as { browser: unknown }).browser = {
    runtime: { onSuspend: { addListener: (): void => {}, removeListener: (): void => {} } },
    tabs: {
      get: async () => ({ url: 'http://example.com', title: 'Test' }),
    },
    storage: {
      local: {
        get: async () => (stubs.settings ? { settings: stubs.settings } : {}),
        set: async () => undefined,
      },
    },
    downloads: {
      download: async (opts: Parameters<DownloadFn>[0]): Promise<number | undefined> => {
        const id = await (stubs.download ?? (async (): Promise<number> => 1))(opts);
        if (id !== undefined) {
          for (const listener of listeners) listener({ id, state: { current: 'complete' } });
        }
        return id;
      },
      onChanged: {
        addListener: (listener: DownloadListener): void => {
          listeners.add(listener);
        },
        removeListener: (listener: DownloadListener): void => {
          listeners.delete(listener);
        },
      },
    },
  };
  return await import('./RecordingsService');
}

async function captureResult(
  svc: Awaited<ReturnType<typeof loadService>>,
  tabId: number,
  overrides: Partial<CaptureResult> = {},
): Promise<CaptureResult> {
  const startedAt = Date.UTC(2026, 0, 1);
  const result: CaptureResult = {
    captureId: await svc.beginCapture(tabId, 0),
    chunkCount: 1,
    mimeType: 'audio/webm',
    durationMs: 1000,
    startedAt,
    endedAt: startedAt + 1000,
    ...overrides,
  };
  await svc.appendCapture(tabId, 0, {
    captureId: result.captureId,
    sequence: 0,
    blob: new Blob(['audio-bytes'], { type: result.mimeType }),
    startedAt: result.startedAt,
    endedAt: result.endedAt,
    durationMs: result.durationMs,
  });
  return result;
}

describe('RecordingsService.saveCapture', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('persists the recording with tab metadata', async () => {
    const svc = await loadService();
    await svc.saveCapture(7, 0, await captureResult(svc, 7));
    const list = await svc.listRecordings();
    expect(list).toHaveLength(1);
    expect(list[0]?.sourceHost).toBe('example.com');
  });

  it('auto-exports through the downloads API when enabled', async () => {
    const downloads: { filename: string; conflictAction?: string }[] = [];
    const svc = await loadService({
      settings: { autoExport: true },
      download: async (opts) => {
        downloads.push(opts);
        return 1;
      },
    });
    await svc.saveCapture(7, 0, await captureResult(svc, 7));
    expect(downloads).toHaveLength(1);
    expect(downloads[0]?.filename).toMatch(/example\.com/);
    // Original is the default: the captured WebM is exported without conversion.
    expect(downloads[0]?.filename).toMatch(/\.webm$/);
    expect(downloads[0]?.conflictAction).toBe('uniquify');
  });

  it('honors the MP3 export format setting', async () => {
    const downloads: { filename: string }[] = [];
    const svc = await loadService({
      settings: { autoExport: true, exportFormat: 'mp3' },
      download: async (opts) => {
        downloads.push(opts);
        return 1;
      },
    });
    await svc.saveCapture(7, 0, await captureResult(svc, 7));
    expect(downloads[0]?.filename).toMatch(/\.mp3$/);
  });

  it('does not export when autoExport is off', async () => {
    const downloads: unknown[] = [];
    const svc = await loadService({
      download: async (opts) => {
        downloads.push(opts);
        return 1;
      },
    });
    await svc.saveCapture(7, 0, await captureResult(svc, 7));
    expect(downloads).toHaveLength(0);
  });

  it('prunes oldest recordings beyond maxRecordings', async () => {
    const svc = await loadService({ settings: { maxRecordings: 2 } });
    await svc.saveCapture(1, 0, await captureResult(svc, 1, { startedAt: 100, endedAt: 200 }));
    await svc.saveCapture(2, 0, await captureResult(svc, 2, { startedAt: 300, endedAt: 400 }));
    await svc.saveCapture(3, 0, await captureResult(svc, 3, { startedAt: 500, endedAt: 600 }));
    const list = await svc.listRecordings();
    expect(list).toHaveLength(2);
    expect(list.map((r) => r.startedAt)).not.toContain(100);
  });
});

describe('RecordingsService.exportRecordingById', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('exports an existing recording and errors on a missing id', async () => {
    const downloads: unknown[] = [];
    const svc = await loadService({
      download: async (opts) => {
        downloads.push(opts);
        return 1;
      },
    });
    await svc.saveCapture(7, 0, await captureResult(svc, 7));
    const [m] = await svc.listRecordings();
    const ok = await svc.exportRecordingById(m!.id);
    expect(ok.ok).toBe(true);
    expect(downloads).toHaveLength(1);

    const missing = await svc.exportRecordingById('does-not-exist');
    expect(missing.ok).toBe(false);
  });
});
