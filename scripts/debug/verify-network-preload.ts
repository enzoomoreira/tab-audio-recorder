import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { Driver, Options, ServiceBuilder } from 'selenium-webdriver/firefox';
import { download } from 'geckodriver';
import { extensionBaseUrl } from '../../test/e2e/fixture';

async function bounded<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject): void => {
        timer = setTimeout((): void => reject(new Error('Operation exceeded 10s')), 10_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const originalFetch = globalThis.fetch;
globalThis.fetch = ((input, init) =>
  originalFetch(input, { ...init, signal: AbortSignal.timeout(10_000) })) as typeof fetch;
const path = await bounded(download());
globalThis.fetch = originalFetch;
const options = new Options().addArguments('-headless');
options.setPreference('media.autoplay.default', 0);
options.setPreference('media.autoplay.blocking_policy', 0);
const driver = Driver.createSession(
  options,
  new ServiceBuilder(path).addArguments('--allow-system-access').build(),
);
try {
  await bounded(driver.getSession());
  await bounded(driver.manage().setTimeouts({ script: 10_000, pageLoad: 10_000 }));
  await bounded(driver.installAddon(resolve('dist'), true));
  const base = await bounded(extensionBaseUrl(driver));
  // Same origin as the reported sound, without YouTube's unrelated autoplay UI.
  await bounded(driver.get('https://www.youtube.com/robots.txt'));
  const mediaHandle = await bounded(driver.getWindowHandle());
  const preload = await bounded(
    driver.executeAsyncScript<{ bytes: number; status: number }>(`
      const done = arguments[arguments.length - 1];
      fetch('/s/search/audio/failure.mp3', {signal:AbortSignal.timeout(9000)})
        .then(async response => done({status:response.status,bytes:(await response.arrayBuffer()).byteLength}))
        .catch(error => done({error:String(error)}));
    `),
  );
  assert.equal(preload.status, 200);
  assert.ok(preload.bytes > 0);
  await bounded(driver.switchTo().newWindow('tab'));
  await bounded(driver.get(`${base}/app/index.html`));
  const appHandle = await bounded(driver.getWindowHandle());
  const result = await bounded(
    driver.executeAsyncScript<Record<string, unknown>>(`
      const done = arguments[arguments.length - 1];
      (async () => {
        const tab = (await browser.tabs.query({})).find(tab => tab.url === 'https://www.youtube.com/robots.txt');
        const rejected = await browser.tabs.sendMessage(tab.id, {
          type:'START_NETWORK_CAPTURE',
          payload:{url:'https://www.youtube.com/s/search/audio/failure.mp3',captureId:'unowned-preload'}
        },{frameId:0});
        const toggle = await browser.runtime.sendMessage({type:'TOGGLE_RECORDING',payload:{tabId:tab.id}});
        const state = await browser.runtime.sendMessage({type:'GET_TAB_STATE',payload:{tabId:tab.id}});
        const recordings = await browser.runtime.sendMessage({type:'LIST_RECORDINGS',payload:{}});
        return {rejected,toggle,state,recordingCount:recordings.length};
      })().then(done,error => done({error:String(error)}));
    `),
  );
  assert.equal(result.error, undefined);
  assert.equal((result.rejected as { armable: boolean }).armable, true);
  assert.equal((result.toggle as { ok: boolean }).ok, true);
  assert.equal((result.state as { state: string }).state, 'armed');
  assert.equal(result.recordingCount, 0);
  await bounded(driver.switchTo().window(mediaHandle));
  await bounded(driver.executeScript(await Bun.file('test-pages/lib/audio.js').text()));
  await bounded(
    driver.executeAsyncScript(`
      const done = arguments[arguments.length - 1];
      window.reproAudio = new Audio(window.sineWavUrl(8));
      window.reproAudio.play().then(() => setTimeout(() => done(true),1400),error => done({error:String(error)}));
    `),
  );
  await bounded(driver.switchTo().window(appHandle));
  const capture = await bounded(
    driver.executeAsyncScript<Record<string, unknown>>(`
      const done = arguments[arguments.length - 1];
      (async () => {
        const tab = (await browser.tabs.query({})).find(tab => tab.url === 'https://www.youtube.com/robots.txt');
        const state = await browser.runtime.sendMessage({type:'GET_TAB_STATE',payload:{tabId:tab.id}});
        const stopped = await browser.runtime.sendMessage({type:'TOGGLE_RECORDING',payload:{tabId:tab.id}});
        let recordings = [];
        for (let attempt = 0; attempt < 20; attempt++) {
          recordings = await browser.runtime.sendMessage({type:'LIST_RECORDINGS',payload:{}});
          if (recordings.length) break;
          await new Promise(resolve => setTimeout(resolve,100));
        }
        if (recordings.length !== 1) throw new Error('Expected one completed recording');
        const blob = await browser.runtime.sendMessage({type:'GET_BLOB',payload:{id:recordings[0].id}});
        const context = new AudioContext();
        const audio = await context.decodeAudioData(await blob.arrayBuffer());
        await context.close();
        let peak = 0;
        for (const sample of audio.getChannelData(0)) peak = Math.max(peak,Math.abs(sample));
        return {state,stopped,recordingCount:recordings.length,duration:audio.duration,peak,mimeType:blob.type};
      })().then(done,error => done({error:String(error)}));
    `),
  );
  assert.equal(capture.error, undefined);
  assert.equal((capture.state as { state: string }).state, 'recording');
  assert.equal((capture.stopped as { ok: boolean }).ok, true);
  assert.ok((capture.duration as number) > 1);
  assert.ok((capture.peak as number) > 0.1);
  console.log(
    'PASS Firefox production: preloaded failure.mp3 rejected; toggle armed; no recording',
  );
  console.log('PASS subsequent playback captured, saved and decoded');
  console.log(JSON.stringify({ preload, ...result, capture }, null, 2));
} finally {
  await bounded(driver.quit());
}
