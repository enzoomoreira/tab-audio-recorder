// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { withDuration } from './webmDuration';

const prefix = [0x1a, 0x45, 0xdf, 0xa3, 0x2a, 0xd7, 0xb1, 0x83, 0x0f, 0x42, 0x40];

function webm(duration: number, body = 3000): Blob {
  const value = new DataView(new ArrayBuffer(8));
  value.setFloat64(0, duration);
  const audio = new Uint8Array(body).fill(7);
  return new Blob([new Uint8Array([...prefix, 0x44, 0x89, 0x88]), value, audio], {
    type: 'audio/webm;codecs=opus',
  });
}

async function durationIn(blob: Blob): Promise<number> {
  return new DataView(await blob.arrayBuffer()).getFloat64(prefix.length + 3);
}

describe('withDuration', () => {
  it('fills the empty duration and keeps every other byte', async () => {
    const original = webm(0);
    const fixed = await withDuration(original, 1_200_000);
    expect(await durationIn(fixed)).toBe(1_200_000);
    expect(fixed.size).toBe(original.size);
    expect(fixed.type).toBe(original.type);
    expect(await fixed.slice(22).text()).toBe(await original.slice(22).text());
  });

  it('leaves an existing duration and other formats alone', async () => {
    const known = webm(5000);
    expect(await withDuration(known, 9000)).toBe(known);
    const mp3 = new Blob(['ID3'], { type: 'audio/mpeg' });
    expect(await withDuration(mp3, 9000)).toBe(mp3);
  });
});
