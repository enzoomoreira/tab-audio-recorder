import assert from 'node:assert/strict';
import { Window } from 'happy-dom';
import { AudioPlayer } from '../../src/app/AudioPlayer';

const window = new Window();
Object.assign(globalThis, { document: window.document });
const audioElements: FakeAudio[] = [];

class FakeAudio extends EventTarget {
  src = '';
  preload = '';
  paused = true;
  duration = 60;
  currentTime = 0;
  playError: Error | null = null;

  constructor() {
    super();
    audioElements.push(this);
  }

  async play(): Promise<void> {
    if (this.playError) throw this.playError;
    this.paused = false;
    this.dispatchEvent(new Event('play'));
  }

  pause(): void {
    this.paused = true;
    this.dispatchEvent(new Event('pause'));
  }

  removeAttribute(): void {
    this.src = '';
  }

  load(): void {}
}

Object.assign(globalThis, { Audio: FakeAudio });

function player(loader: () => Promise<string | null>): {
  instance: AudioPlayer;
  button: HTMLButtonElement;
  audio: FakeAudio;
} {
  const container = document.createElement('div');
  for (const [tag, className] of [
    ['button', 'player__btn'],
    ['input', 'player__scrubber'],
    ['span', 'player__time'],
  ]) {
    const element = document.createElement(tag!);
    element.className = className!;
    container.append(element);
  }
  const instance = new AudioPlayer(container, 60_000, loader);
  return {
    instance,
    button: container.querySelector('button')!,
    audio: audioElements.at(-1)!,
  };
}

async function flush(): Promise<void> {
  for (let turn = 0; turn < 10; turn++) await Promise.resolve();
}

const first = player(async () => 'blob:first');
const second = player(async () => 'blob:second');
first.button.click();
await flush();
first.audio.currentTime = 12;
second.button.click();
await flush();
assert.equal(first.audio.paused, true);
assert.equal(second.audio.paused, false);
assert.equal(first.audio.currentTime, 12);
assert.equal(first.button.getAttribute('aria-label'), 'Play');
first.button.click();
await flush();
assert.equal(first.audio.paused, false);
assert.equal(second.audio.paused, true);
first.button.click();
await flush();
assert.equal(first.audio.paused, true);
console.log('PASS: switching pauses the previous audio, preserves position and toggles pause');

let finishLoad!: (url: string) => void;
const delayed = player(
  () =>
    new Promise<string>((resolve) => {
      finishLoad = resolve;
    }),
);
delayed.button.click();
second.button.click();
await flush();
finishLoad('blob:delayed');
await flush();
assert.equal(delayed.audio.paused, true);
assert.equal(second.audio.paused, false);
console.log('PASS: an older pending load cannot replace the latest selection');

first.audio.playError = new Error('Playback rejected');
first.button.click();
await flush();
assert.equal(first.audio.paused, true);
assert.equal(second.audio.paused, true);
assert.equal(first.button.title, 'Playback rejected');
second.button.click();
await flush();
assert.equal(second.audio.paused, false);
second.instance.destroy();
assert.equal(second.audio.paused, true);
first.instance.destroy();
delayed.instance.destroy();
console.log('PASS: rejected playback remains retryable and destroying a player stops it');
await window.happyDOM.close();
