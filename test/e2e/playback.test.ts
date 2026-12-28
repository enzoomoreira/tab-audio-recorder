// @vitest-environment node
// Playback changes while a recording runs, checked by decoding what was saved.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { launchDriver, type E2EContext } from './fixture';
import { startServer, type StaticServer } from './server';
import {
  armRecording,
  startRecording,
  stopRecording,
  analyzeRecording,
  chooseBitrate,
  seekInManager,
  clearRecordings,
  dumpDiagnostics,
} from './helpers';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('E2E playback changes', () => {
  let server: StaticServer;
  let ctx: E2EContext;

  beforeAll(async () => {
    server = await startServer();
    ctx = await launchDriver(server.url, server.urlAlt);
  }, 60_000);

  afterAll(async () => {
    await ctx?.driver.quit().catch(() => undefined);
    await server?.close();
  });

  beforeEach(async () => {
    await clearRecordings(ctx.driver);
    await ctx.driver.get(`${ctx.baseUrl}/16-scripted.html`);
  });

  afterEach(async (testCtx) => {
    if (testCtx.task.result?.state === 'fail') {
      await dumpDiagnostics(ctx.driver, testCtx.task.name);
    }
  });

  const inPage = (script: string): Promise<unknown> =>
    ctx.driver.executeScript(`return (async () => { ${script} })();`);

  it('keeps recording when the player loads its next track', async () => {
    await inPage(`window.player = new Audio(sineWavUrl(30, 440)); await player.play();`);
    await startRecording(ctx.driver);
    await sleep(3000);
    await inPage(`player.src = sineWavUrl(30, 880); await player.play();`);
    await sleep(3000);
    await stopRecording(ctx.driver);
    const result = await analyzeRecording(ctx.driver);
    expect(result?.status).toBe('complete');
    expect(result?.tones).toContain(440);
    expect(result?.tones).toContain(880);
    expect(result?.decodedSec).toBeGreaterThan(5);
  }, 60_000);

  it('adds no silence between tracks and saves the real duration', async () => {
    await inPage(`window.player = new Audio(sineWavUrl(2, 440)); await player.play();`);
    await startRecording(ctx.driver);
    await sleep(5000);
    await inPage(`player.src = sineWavUrl(30, 880); await player.play();`);
    await sleep(3000);
    await stopRecording(ctx.driver);
    const result = await analyzeRecording(ctx.driver);
    expect(result?.tones).not.toContain(0);
    expect(result?.tones).toContain(880);
    expect(Math.abs(result!.durationMs / 1000 - result!.decodedSec)).toBeLessThan(0.5);
  }, 60_000);

  it('ignores a playing video that has no audio track', async () => {
    await inPage(
      `const canvas = document.createElement('canvas');
       const paint = canvas.getContext('2d');
       setInterval(() => paint.fillRect(0, 0, Math.random() * 99, 9), 40);
       window.video = document.createElement('video');
       video.srcObject = canvas.captureStream(25);
       await video.play();
       window.player = new Audio(sineWavUrl(30, 440));
       await player.play();`,
    );
    await startRecording(ctx.driver);
    await sleep(3000);
    await stopRecording(ctx.driver);
    expect((await analyzeRecording(ctx.driver))?.tones).toContain(440);
  }, 60_000);

  it('records a sandboxed iframe', async () => {
    await inPage(
      `const frame = document.createElement('iframe');
       frame.sandbox = 'allow-scripts';
       frame.allow = 'autoplay';
       frame.src = location.href;
       await new Promise((resolve) => { frame.onload = resolve; document.body.append(frame); });`,
    );
    await ctx.driver.switchTo().frame(0);
    await inPage(`window.player = new Audio(sineWavUrl(30, 440)); await player.play();`);
    await ctx.driver.switchTo().defaultContent();
    await startRecording(ctx.driver);
    await sleep(3000);
    await stopRecording(ctx.driver);
    expect((await analyzeRecording(ctx.driver))?.tones).toContain(440);
  }, 60_000);

  it('records a local file', async () => {
    await ctx.driver.get(pathToFileURL(resolve('test-pages/16-scripted.html')).href);
    await inPage(`window.player = new Audio(sineWavUrl(30, 440)); await player.play();`);
    await startRecording(ctx.driver);
    await sleep(3000);
    await stopRecording(ctx.driver);
    expect((await analyzeRecording(ctx.driver))?.tones).toContain(440);
  }, 60_000);

  it.each([
    [
      'autoplay outside the document',
      `window.player = new Audio(); player.autoplay = true; player.src = sineWavUrl(30, 440);`,
    ],
    [
      'autoplay in a closed shadow root',
      `const host = document.body.appendChild(document.createElement('div'));
       host.attachShadow({ mode: 'closed' }).innerHTML =
         '<audio autoplay src="' + sineWavUrl(30, 440) + '"></audio>';`,
    ],
    [
      'an iframe without a URL of its own',
      `const frame = document.createElement('iframe');
       frame.srcdoc = '<audio autoplay src="' + sineWavUrl(30, 440) + '"></audio>';
       document.body.append(frame);`,
    ],
    [
      'a player that started before many others',
      `window.player = new Audio(sineWavUrl(30, 440));
       await player.play();
       window.others = [];
       for (let i = 0; i < 17; i++) {
         const other = new Audio(sineWavUrl(1, 880));
         others.push(other);
         await other.play();
         other.pause();
       }`,
    ],
  ])(
    'finds %s',
    async (_, script) => {
      await inPage(script);
      await sleep(500);
      await startRecording(ctx.driver);
      await sleep(3000);
      await stopRecording(ctx.driver);
      expect((await analyzeRecording(ctx.driver))?.tones).toContain(440);
    },
    60_000,
  );

  it.each([320, 510])(
    'captures at %i kbps',
    async (target: number) => {
      await chooseBitrate(ctx.driver, target * 1000);
      await ctx.driver.get(`${ctx.baseUrl}/16-scripted.html`);
      await inPage(
        `const context = new AudioContext();
       const noise = context.createBuffer(2, context.sampleRate * 2, context.sampleRate);
       for (const channel of [0, 1]) {
         const samples = noise.getChannelData(channel);
         for (let i = 0; i < samples.length; i++) samples[i] = Math.random() - 0.5;
       }
       window.player = new AudioBufferSourceNode(context, { buffer: noise, loop: true });
       player.connect(context.destination);
       player.start();`,
      );
      await sleep(500);
      await startRecording(ctx.driver);
      await sleep(5000);
      await stopRecording(ctx.driver);
      const result = await analyzeRecording(ctx.driver);
      await chooseBitrate(ctx.driver, 128_000);
      const kbps = (result!.sizeBytes * 8) / result!.durationMs;
      console.log(`Captured at ${kbps.toFixed(0)} of ${target} kbps`);
      expect(kbps).toBeGreaterThan(target * 0.9);
      expect(kbps).toBeLessThan(target * 1.1);
    },
    60_000,
  );

  it('seeks forward in the recordings manager while playing', async () => {
    await inPage(`window.player = new Audio(sineWavUrl(30, 440)); await player.play();`);
    await startRecording(ctx.driver);
    await sleep(8000);
    await stopRecording(ctx.driver);
    const { before, after } = await seekInManager(ctx.driver, 0.6);
    expect(before).toMatch(/^0:0[01] \/ 0:0[78]$/);
    expect(after).toMatch(/^0:0[56] /);
  }, 60_000);

  it('records media served by another site without CORS', async () => {
    await inPage(
      `window.player = new Audio('${ctx.altUrl}/assets/sample.webm'); player.loop = true;
       await player.play();`,
    );
    await startRecording(ctx.driver);
    await sleep(4000);
    await stopRecording(ctx.driver);
    const result = await analyzeRecording(ctx.driver);
    expect(result?.status).toBe('complete');
    expect(result?.decodedSec).toBeGreaterThan(3);
    expect(result?.tones).not.toContain(0);
  }, 60_000);

  it('mixes Web Audio contexts, including one created while recording', async () => {
    await inPage(
      `window.play = (frequency, gain) => {
         const context = new AudioContext();
         const tone = new OscillatorNode(context, { frequency });
         tone.connect(new GainNode(context, { gain })).connect(context.destination);
         tone.start();
         return context;
       };
       window.silent = play(300, 0);
       window.first = play(440, 0.3);`,
    );
    await sleep(500);
    await startRecording(ctx.driver);
    await sleep(3000);
    await inPage(`await first.close(); window.next = play(880, 0.3);`);
    await sleep(3000);
    await stopRecording(ctx.driver);
    const result = await analyzeRecording(ctx.driver);
    expect(result?.tones).toContain(440);
    expect(result?.tones).toContain(880);
  }, 60_000);

  it('auto-captures Web Audio once armed, but not a silent context', async () => {
    await inPage(
      `window.context = new AudioContext();
       window.gain = new GainNode(context, { gain: 0 });
       const tone = new OscillatorNode(context, { frequency: 880 });
       tone.connect(gain).connect(context.destination);`,
    );
    await armRecording(ctx.driver);
    await sleep(1000);
    // Starting the oscillator is what the armed tab must react to.
    await inPage(
      `const tone = new OscillatorNode(context, { frequency: 880 });
       tone.connect(context.destination); tone.start();`,
    );
    await sleep(3000);
    await stopRecording(ctx.driver);
    const result = await analyzeRecording(ctx.driver);
    expect(result?.tones).toContain(880);
    expect(result?.tones).not.toContain(0);
  }, 60_000);

  it('starts right away when armed while media is already playing', async () => {
    await inPage(`window.player = new Audio(sineWavUrl(30, 440)); await player.play();`);
    await armRecording(ctx.driver);
    await sleep(3000);
    await stopRecording(ctx.driver);
    expect((await analyzeRecording(ctx.driver))?.tones).toContain(440);
  }, 60_000);

  it('survives a player that reloads its media right after an armed start', async () => {
    await inPage(`window.player = new Audio(sineWavUrl(30, 440));`);
    await armRecording(ctx.driver);
    await sleep(500);
    await inPage(
      `await player.play();
       await new Promise((resolve) => setTimeout(resolve, 250));
       player.src = sineWavUrl(30, 880);
       await player.play();`,
    );
    await sleep(4000);
    await stopRecording(ctx.driver);
    const result = await analyzeRecording(ctx.driver);
    expect(result?.tones).toContain(880);
    expect(result?.decodedSec).toBeGreaterThan(3);
  }, 60_000);

  it('auto-captures cross-site media once armed', async () => {
    await armRecording(ctx.driver);
    await sleep(1000);
    await inPage(
      `window.player = new Audio('${ctx.altUrl}/assets/sample.webm'); player.loop = true;
       await player.play();`,
    );
    await sleep(4000);
    await stopRecording(ctx.driver);
    const result = await analyzeRecording(ctx.driver);
    expect(result?.decodedSec).toBeGreaterThan(2.5);
    expect(result?.tones).not.toContain(0);
  }, 60_000);

  it('follows players that use one element per track', async () => {
    await inPage(
      `window.first = new Audio(sineWavUrl(30, 440));
       window.second = new Audio(sineWavUrl(30, 880));
       await first.play();`,
    );
    await startRecording(ctx.driver);
    await sleep(3000);
    // The next element starts just before the current one stops.
    await inPage(`await second.play(); first.pause();`);
    await sleep(3000);
    await stopRecording(ctx.driver);
    const result = await analyzeRecording(ctx.driver);
    expect(result?.tones).toContain(440);
    expect(result?.tones).toContain(880);
  }, 60_000);
});
