// Duration element inside the segment info: 2-byte ID, then the size of a float64.
const DURATION_ID = [0x44, 0x89, 0x88];
const HEADER_BYTES = 1024;

/**
 * Firefox's MediaRecorder leaves the WebM duration at zero, which players read as
 * endless and refuse to seek. The field exists, so it can be filled in place.
 */
export async function withDuration(blob: Blob, durationMs: number): Promise<Blob> {
  if (!blob.type.startsWith('audio/webm')) return blob;
  const header = new Uint8Array(await blob.slice(0, HEADER_BYTES).arrayBuffer());
  const at = header.findIndex((_, i) => DURATION_ID.every((byte, j) => header[i + j] === byte));
  if (at === -1) return blob;
  const view = new DataView(header.buffer);
  const valueAt = at + DURATION_ID.length;
  if (view.getFloat64(valueAt) !== 0) return blob;
  view.setFloat64(valueAt, durationMs);
  return new Blob([header, blob.slice(HEADER_BYTES)], { type: blob.type });
}
