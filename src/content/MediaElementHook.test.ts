import { describe, it, expect } from 'vitest';
import { TAG, TAG_PAGE } from './pageBridge';

describe('MediaElementHook', () => {
  it('finds media that was already playing when the hook loads', async () => {
    const player = document.body.appendChild(document.createElement('audio'));
    Object.defineProperty(player, 'paused', { value: false });
    Object.defineProperty(player, 'readyState', { value: 4 });
    await import('./MediaElementHook');

    const reply = new Promise<{ playing: boolean }>((resolve) => {
      window.addEventListener('message', (event) => {
        if (event.data?.source === TAG_PAGE) resolve(event.data);
      });
    });
    window.dispatchEvent(
      new MessageEvent('message', { data: { source: TAG, type: 'EL_PROBE' }, source: window }),
    );
    expect((await reply).playing).toBe(true);
  });
});
