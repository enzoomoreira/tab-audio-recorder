import { CrossOriginError, MediaElementRecorder } from './MediaElementRecorder';
import { MirrorRecorder } from './MirrorRecorder';
import { WebAudioRecorder } from './WebAudioRecorder';
import { createLogger, setVerbose } from '../shared/Logger';
import { getSettings, onSettingsChanged } from '../shared/Settings';
import { postToPage } from './pageBridge';
import type { BgToContentMessage, IRecorder, ActionResult } from '../types';

const logger = createLogger('Content');

// Guard against double-injection
const WIN = window as unknown as { __tabAudioRecorderLoaded?: boolean };
if (WIN.__tabAudioRecorderLoaded) {
  logger.debug('Already loaded, skipping');
} else {
  WIN.__tabAudioRecorderLoaded = true;

  function applyLogging(enabled: boolean): void {
    setVerbose(enabled);
    postToPage({ type: 'SET_LOGGING' });
    logger.debug('Verbose logging enabled', { origin: location.origin });
  }

  const loggingReady = getSettings().then((settings): void => {
    applyLogging(settings.verboseLogging);
  });
  onSettingsChanged((settings): void => applyLogging(settings.verboseLogging));

  let activeRecorder: IRecorder | null = null;
  let activeCaptureId: string | null = null;
  // A media-element recorder waiting for eligible playback to auto-start. Distinct
  // from activeRecorder: it is not yet recording, only armed. Promoted to
  // activeRecorder once it fires.
  let armedRecorder: MediaElementRecorder | null = null;
  let armedCaptureId: string | null = null;

  // Make a started recorder the active one. A failure mid-capture (not triggered
  // by stop) clears local state and notifies the background.
  function activate(rec: IRecorder, captureId: string): void {
    activeRecorder = rec;
    activeCaptureId = captureId;
    rec.onError = (reason) => {
      logger.error('Recorder errored mid-capture:', reason);
      if (activeRecorder === rec) {
        activeRecorder = null;
        activeCaptureId = null;
      }
      void browser.runtime.sendMessage({ type: 'RECORDING_ERROR', payload: { reason, captureId } });
    };
  }

  browser.runtime.onMessage.addListener(async (message: BgToContentMessage): Promise<unknown> => {
    await loggingReady;
    logger.debug('Capture command', {
      type: message.type,
      captureId:
        'payload' in message && 'captureId' in message.payload
          ? message.payload.captureId
          : undefined,
      activeCaptureId,
      armedCaptureId,
    });
    if (message.type === 'CHECK_MEDIA') {
      return new MediaElementRecorder()
        .probe()
        .then((r) => ({ found: r.found, playing: r.playing }));
    }

    if (message.type === 'START_CAPTURE') {
      const { bitrate, captureId } = message.payload;
      return handleStart(new MediaElementRecorder(), bitrate, captureId);
    }

    if (message.type === 'START_MIRROR_CAPTURE') {
      const { bitrate, captureId } = message.payload;
      return handleStart(new MirrorRecorder(), bitrate, captureId);
    }

    if (message.type === 'START_WEBAUDIO_CAPTURE') {
      return handleStartWebAudio(message.payload.bitrate, message.payload.captureId);
    }

    if (message.type === 'STOP_CAPTURE') {
      if (message.payload.captureId !== activeCaptureId)
        return Promise.resolve({ ok: false, error: 'Recording session is no longer active.' });
      return handleStop();
    }

    if (message.type === 'ARM_CAPTURE') {
      return Promise.resolve(handleArm(message.payload.bitrate, message.payload.captureId));
    }

    if (message.type === 'DISARM_CAPTURE') {
      if (message.payload.captureId !== armedCaptureId) return Promise.resolve({ ok: true });
      armedRecorder?.disarm();
      armedRecorder = null;
      armedCaptureId = null;
      return Promise.resolve({ ok: true });
    }

    if (message.type === 'ABORT_CAPTURE') {
      if (message.payload.captureId === activeCaptureId) {
        activeRecorder?.abort();
        activeRecorder = null;
        activeCaptureId = null;
      }
      if (message.payload.captureId === armedCaptureId) {
        armedRecorder?.disarm();
        armedRecorder = null;
        armedCaptureId = null;
      }
      return Promise.resolve({ ok: true });
    }

    return undefined;
  });

  async function handleStart(
    rec: IRecorder,
    bitrate: number,
    captureId: string,
  ): Promise<ActionResult> {
    if (activeRecorder?.isRecording()) {
      return { ok: false, error: 'Already recording' };
    }
    try {
      await rec.start(bitrate, captureId);
      activate(rec, captureId);
      return { ok: true };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      logger.error('Capture start failed:', error);
      return { ok: false, error, crossOrigin: err instanceof CrossOriginError };
    }
  }

  // Arms a media-element recorder. Capture does not start now -- the MAIN-world
  // hook starts it when playback becomes eligible and signals back via
  // onArmFired, at which point the recorder becomes the active one and the
  // background is told to flip the tab to 'recording'.
  function handleArm(bitrate: number, captureId: string): ActionResult {
    if (activeRecorder?.isRecording()) {
      return { ok: false, error: 'Already recording' };
    }
    armedRecorder?.disarm();
    const rec = new MediaElementRecorder();
    const clearArmed = (): void => {
      if (armedRecorder !== rec) return;
      armedRecorder = null;
      armedCaptureId = null;
    };
    const announceStart = (): void => {
      void browser.runtime.sendMessage({ type: 'ARMED_STARTED', payload: { captureId } });
    };
    rec.onArmFired = () => {
      clearArmed();
      activate(rec, captureId);
      announceStart();
    };
    rec.onArmFailed = async (reason, crossOrigin) => {
      clearArmed();
      const result: ActionResult = crossOrigin
        ? await handleStart(new MirrorRecorder(), bitrate, captureId)
        : { ok: false, error: reason };
      if (result.ok) announceStart();
      else
        void browser.runtime.sendMessage({
          type: 'RECORDING_ERROR',
          payload: { reason: result.error, captureId },
        });
    };
    armedRecorder = rec;
    armedCaptureId = captureId;
    rec.arm(bitrate, captureId);
    return { ok: true };
  }

  async function handleStartWebAudio(bitrate: number, captureId: string): Promise<ActionResult> {
    const rec = new WebAudioRecorder();
    if (!(await rec.probe())) {
      return {
        ok: false,
        armable: true,
        error: 'No active Web Audio output detected on this page',
      };
    }
    return handleStart(rec, bitrate, captureId);
  }

  async function handleStop(): Promise<ActionResult> {
    if (!activeRecorder?.isRecording()) {
      return { ok: false, error: 'Not recording' };
    }
    const captureId = activeCaptureId!;
    const recorder = activeRecorder;
    try {
      const result = await recorder.stop();
      logger.debug('Capture completed', result);
      if (activeRecorder === recorder) {
        activeRecorder = null;
        activeCaptureId = null;
      }
      // All audio chunks have committed before completion is announced.
      void browser.runtime.sendMessage({ type: 'RECORDING_COMPLETE', payload: result });
      return { ok: true };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      logger.error('Stop failed:', error);
      if (activeRecorder === recorder) {
        activeRecorder = null;
        activeCaptureId = null;
      }
      void browser.runtime.sendMessage({
        type: 'RECORDING_ERROR',
        payload: { reason: error, captureId },
      });
      return { ok: false, error };
    }
  }

  // Test bridge: E2E-builds only, localhost-only. Lets specs trigger START/STOP
  // via dispatchEvent without needing the popup UI. The outer `__TEST_BRIDGE__`
  // check is replaced by Vite at build time -- production builds (where
  // VITE_TEST_BRIDGE is not set) strip the entire block as dead code, so no
  // localhost page can ever reach the background via this path.
  if (__TEST_BRIDGE__ && (location.hostname === '127.0.0.1' || location.hostname === 'localhost')) {
    window.addEventListener('tab-audio-recorder-cmd', (event) => {
      const detail = (event as CustomEvent).detail;
      if (detail === 'START') {
        void browser.runtime.sendMessage({ type: 'TEST_START_RECORDING' });
      } else if (detail === 'STOP') {
        void browser.runtime.sendMessage({ type: 'TEST_STOP_RECORDING' });
      } else if (detail === 'ARM') {
        void browser.runtime.sendMessage({ type: 'TEST_ARM_RECORDING' });
      }
    });
    logger.info('Test bridge enabled on', location.origin);
  }

  logger.info('Loaded');
}
