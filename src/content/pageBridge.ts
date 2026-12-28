// Shared ISOLATED-world <-> MAIN-world postMessage plumbing for the content
// recorders. The element and Web Audio strategies each pair an ISOLATED-world
// driver (a PageRecorder) with a MAIN-world hook, and both speak the same tagged
// protocol. The transport --
// posting to the page, awaiting a typed reply, and subscribing to spontaneous
// messages -- lives here once instead of being copied into each driver.

import { createLogger, isVerbose } from '../shared/Logger';

const logger = createLogger('PageBridge');

/** Message prefix of each MAIN-world hook: media elements or Web Audio. */
export type HookPrefix = 'EL_' | 'WA_';

export const TAG = 'tab-audio-recorder';
export const TAG_PAGE = 'tab-audio-recorder-page';

/**
 * Post to this same window, whose two worlds are the only listeners. Sandboxed
 * frames and local files have an opaque origin that cannot be named as a target.
 */
export function postToSelf(message: Record<string, unknown>): void {
  window.postMessage(message, '*');
}

/** Send a tagged message to the MAIN-world hook. Tags route messages; they do not authenticate them. */
export function postToPage(payload: Record<string, unknown>): void {
  if (!String(payload.type).endsWith('CHUNK_ACK')) {
    logger.debug('Page command', { type: payload.type, captureId: payload.captureId });
  }
  postToSelf({ source: TAG, ...payload, verboseLogging: isVerbose() });
}

/** Resolve with the next MAIN-world reply of the given `type`, or reject on timeout. */
export function waitForReply<T>(type: string, timeoutMs = 10_000, captureId?: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const startedAt = performance.now();
    const timer = window.setTimeout(() => {
      window.removeEventListener('message', handler);
      logger.warn('Page reply timed out', { type, captureId, timeoutMs });
      reject(new Error(`Page hook did not respond within ${timeoutMs}ms`));
    }, timeoutMs);

    const handler = (event: MessageEvent): void => {
      if (event.source !== window) return;
      const data = event.data as
        | ({ source?: string; type?: string; captureId?: string } & Record<string, unknown>)
        | null;
      if (!data || data.source !== TAG_PAGE || data.type !== type) return;
      if (captureId !== undefined && data.captureId !== captureId) return;
      window.clearTimeout(timer);
      window.removeEventListener('message', handler);
      logger.debug('Page reply', {
        type,
        captureId: data.captureId,
        ok: data.ok,
        error: data.error,
        playing: data.playing,
        chunkCount: data.chunkCount,
        mimeType: data.mimeType,
        durationMs: data.durationMs,
        elapsedMs: Math.round(performance.now() - startedAt),
      });
      resolve(data as unknown as T);
    };

    window.addEventListener('message', handler);
  });
}

/**
 * Subscribe to spontaneous MAIN-world messages of the given `type` (ones the
 * hook may send at any time, not awaited as a request/response). `handler`
 * receives the message data; returns a disposer that removes the listener.
 */
export function onPageMessage<T extends { type?: string; error?: string }>(
  type: string,
  handler: (data: T) => void,
): () => void {
  const listener = (event: MessageEvent): void => {
    if (event.source !== window) return;
    const data = event.data as ({ source?: string } & T) | null;
    if (!data || data.source !== TAG_PAGE || data.type !== type) return;
    handler(data);
  };
  window.addEventListener('message', listener);
  return () => window.removeEventListener('message', listener);
}
