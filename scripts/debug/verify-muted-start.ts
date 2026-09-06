import assert from 'node:assert/strict';
import { Driver, Options, ServiceBuilder } from 'selenium-webdriver/firefox';
import { download } from 'geckodriver';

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
const driver = Driver.createSession(options, new ServiceBuilder(path).build());
try {
  await bounded(driver.getSession());
  await bounded(driver.manage().setTimeouts({ script: 10_000, pageLoad: 10_000 }));
  await bounded(driver.get('https://example.com/'));
  const hook = await Bun.file('src/content/MediaElementHook.ts').text();
  await bounded(driver.executeScript(new Bun.Transpiler({ loader: 'ts' }).transformSync(hook)));
  await bounded(driver.executeScript(await Bun.file('test-pages/lib/audio.js').text()));
  const result = await bounded(
    driver.executeAsyncScript<Record<string, unknown>>(`
      const done = arguments[arguments.length - 1];
      (async () => {
        const replies = [], chunks = [];
        const diagnostics = [];
        let verboseLogging = false;
        console.debug = (...args) => diagnostics.push(args);
        window.addEventListener('message', event => {
          const data = event.data;
          if (data.source !== 'tab-audio-recorder-page') return;
          replies.push(data);
          if (data.type === 'EL_CHUNK') {
            chunks.push(data.blob);
            post('EL_CHUNK_ACK', { sequence: data.sequence, ok: true });
          }
        });
        function post(type, extra = {}) {
          window.postMessage({source:'tab-audio-recorder',type,captureId:'muted-repro',verboseLogging,...extra},location.origin);
        }
        function reply(type) {
          return new Promise(resolve => {
            const listener = event => {
              if (event.data.source === 'tab-audio-recorder-page' && event.data.type === type) {
                window.removeEventListener('message',listener);
                resolve(event.data);
              }
            };
            window.addEventListener('message',listener);
          });
        }
        async function probe() {
          const response = reply('EL_PROBE_RESULT'); post('EL_PROBE'); return response;
        }
        const el = document.createElement('video');
        document.body.append(el);
        el.src = window.sineWavUrl(8); el.muted = true;
        await el.play();
        const mutedProbe = await probe();
        const quietCount = diagnostics.length;
        verboseLogging = true; await probe();
        const verboseCount = diagnostics.length;
        verboseLogging = false; await probe();
        const quietAgainCount = diagnostics.length;
        post('EL_ARM'); await probe();
        await new Promise(resolve => setTimeout(resolve,300));
        const firedWhileMuted = replies.some(r => r.type === 'EL_ARM_FIRED');
        const started = reply('EL_ARM_FIRED');
        el.muted = false;
        const start = await started;
        await new Promise(resolve => setTimeout(resolve,1400));
        const stopped = reply('EL_STOPPED'); post('EL_STOP'); const stop = await stopped;
        const context = new AudioContext();
        const decoded = await context.decodeAudioData(await new Blob(chunks).arrayBuffer());
        let peak = 0;
        for (const sample of decoded.getChannelData(0)) peak = Math.max(peak,Math.abs(sample));
        await context.close();
        el.pause();
        const detached = new Audio(window.sineWavUrl(8));
        await detached.play(); detached.pause();
        post('EL_ARM'); await probe();
        const detachedStarted = reply('EL_ARM_FIRED');
        await detached.play();
        const detachedStart = await detachedStarted;
        post('EL_ABORT'); await probe(); detached.pause();
        el.volume = 0; await el.play();
        const zeroVolumeProbe = await probe();
        el.pause();
        return {mutedProbe,firedWhileMuted,start,stop,decodedDuration:decoded.duration,peak,detachedStart,zeroVolumeProbe,quietCount,verboseCount,quietAgainCount};
      })().then(done,error => done({error:String(error)}));
    `),
  );
  assert.equal(result.error, undefined);
  assert.equal(result.quietCount, 0);
  assert.ok((result.verboseCount as number) > 0);
  assert.equal(result.quietAgainCount, result.verboseCount);
  assert.equal((result.mutedProbe as { playing: boolean }).playing, false);
  assert.equal(result.firedWhileMuted, false);
  assert.equal((result.start as { ok: boolean }).ok, true);
  assert.equal((result.stop as { ok: boolean }).ok, true);
  assert.ok((result.decodedDuration as number) >= 1);
  assert.ok((result.peak as number) > 0.1);
  assert.equal((result.detachedStart as { ok: boolean }).ok, true);
  assert.equal((result.zeroVolumeProbe as { playing: boolean }).playing, false);
  console.log(
    'PASS Firefox muted start, unmute capture, decoded audio, detached playback, zero volume',
  );
  console.log(JSON.stringify(result, null, 2));
} finally {
  await bounded(driver.quit());
}
