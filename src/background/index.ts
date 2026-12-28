import {
  startRecording,
  stopRecording,
  toggleRecording,
  armRecording,
  onArmedStarted,
  saveRecording,
  getTabState,
  getTabError,
  getTabProgress,
  onRecordingError,
  onDeadlineAlarm,
  onFrameNavigated,
  clearTab,
  hydrate,
  receiveChunk,
} from './Orchestrator';
import { listRecordings, deleteRecording, getBlob, exportRecordingById } from './RecordingsService';
import { startMirror, syncMirror, stopMirror, abortMirror } from './MirrorPlayer';
import { createLogger, setVerbose, getLogBuffer } from '../shared/Logger';
import { getSettings, onSettingsChanged } from '../shared/Settings';
import type { InboundMessage, AppSection } from '../types';

const logger = createLogger('Background');

// Open the unified app page deep-linked to a section. Find-or-focus: if a tab is
// already on the app page, focus it and just re-target the section via the hash
// (a fragment-only change never reloads the page — the SPA's hashchange listener
// swaps sections). Otherwise open a fresh tab. Keeps the popup's two buttons from
// ever spawning duplicate copies of the same page.
async function openApp(section: AppSection): Promise<void> {
  const base = browser.runtime.getURL('app/index.html');
  const target = `${base}#${section}`;

  const tabs = await browser.tabs.query({});
  const existing = tabs.find((t) => t.url === base || t.url?.startsWith(`${base}#`));

  if (existing?.id != null) {
    await browser.tabs.update(existing.id, { active: true, url: target });
    if (existing.windowId != null) {
      await browser.windows.update(existing.windowId, { focused: true });
    }
    return;
  }
  await browser.tabs.create({ url: target });
}

// --- Boot: rehydrate state (survives MV3 suspension), load settings ---
const ready = (async (): Promise<void> => {
  await hydrate();
  const settings = await getSettings();
  setVerbose(settings.verboseLogging);
  logger.info('Background initialized, verbose logging:', settings.verboseLogging);
})();

onSettingsChanged((settings) => {
  setVerbose(settings.verboseLogging);
});

// --- Message router ---
// `message` is untrusted input typed as the closed InboundMessage union; the
// switch narrows each case so payloads are accessed without `as` casts.
browser.runtime.onMessage.addListener(
  (message: InboundMessage, sender): Promise<unknown> | undefined => {
    return ready.then<unknown>(() => {
      switch (message.type) {
        // --- Popup ---
        case 'GET_TAB_STATE':
          return getTabProgress(message.payload.tabId).then((progress) => ({
            state: getTabState(message.payload.tabId),
            error: getTabError(message.payload.tabId),
            progress,
          }));

        case 'TOGGLE_RECORDING':
          return toggleRecording(message.payload.tabId);

        case 'OPEN_APP':
          return openApp(message.payload.section);

        // --- Content script ---
        case 'CAPTURE_CHUNK': {
          const tabId = sender.tab?.id;
          return tabId == null
            ? { ok: false, error: 'Audio chunks must come from a recording tab.' }
            : receiveChunk(tabId, sender.frameId ?? 0, message.payload);
        }
        case 'MIRROR_START': {
          const { captureId, bitrate, snapshot } = message.payload;
          const tabId = sender.tab?.id;
          return tabId == null
            ? { ok: false, error: 'Mirror capture must come from a recording tab.' }
            : startMirror(tabId, sender.frameId ?? 0, captureId, bitrate, snapshot);
        }
        case 'MIRROR_SYNC':
          return syncMirror(message.payload.captureId, message.payload.snapshot);

        case 'MIRROR_STOP':
          return stopMirror(message.payload.captureId);

        case 'MIRROR_ABORT':
          return abortMirror(message.payload.captureId);

        case 'RECORDING_COMPLETE': {
          const tabId = sender.tab?.id;
          if (tabId != null) {
            return saveRecording(tabId, sender.frameId ?? 0, message.payload).catch(
              (err: unknown) => {
                logger.error('saveRecording threw for tab', tabId, err);
              },
            );
          }
          return undefined;
        }

        case 'RECORDING_ERROR': {
          const tabId = sender.tab?.id;
          logger.error('Recording error on tab', tabId, message.payload.reason);
          if (tabId != null) {
            return onRecordingError(
              tabId,
              sender.frameId ?? 0,
              message.payload.reason,
              message.payload.captureId,
            );
          }
          return undefined;
        }

        case 'ARMED_STARTED': {
          const tabId = sender.tab?.id;
          if (tabId != null)
            return onArmedStarted(tabId, sender.frameId ?? 0, message.payload.captureId);
          return undefined;
        }

        // --- Manager ---
        case 'LIST_RECORDINGS':
          return listRecordings(message.payload.filter, message.payload.sort);

        case 'DELETE_RECORDING':
          return deleteRecording(message.payload.id);

        case 'GET_BLOB':
          return getBlob(message.payload.id);

        case 'EXPORT_RECORDING':
          return exportRecordingById(message.payload.id);

        // --- Test bridge (E2E builds only; bodies stripped from production) ---
        case 'TEST_START_RECORDING': {
          if (!__TEST_BRIDGE__) return undefined;
          const tabId = sender.tab?.id;
          return tabId != null
            ? startRecording(tabId)
            : Promise.resolve({ ok: false, error: 'no tab' });
        }

        case 'TEST_STOP_RECORDING': {
          if (!__TEST_BRIDGE__) return undefined;
          const tabId = sender.tab?.id;
          return tabId != null
            ? stopRecording(tabId)
            : Promise.resolve({ ok: false, error: 'no tab' });
        }

        case 'TEST_ARM_RECORDING': {
          if (!__TEST_BRIDGE__) return undefined;
          const tabId = sender.tab?.id;
          return tabId != null
            ? armRecording(tabId)
            : Promise.resolve({ ok: false, error: 'no tab' });
        }

        case 'TEST_GET_LOGS': {
          if (!__TEST_BRIDGE__) return undefined;
          return Promise.resolve({ logs: getLogBuffer() });
        }

        default:
          return undefined;
      }
    });
  },
);

browser.tabs.onRemoved.addListener((tabId) => {
  void ready.then(() => clearTab(tabId));
});

browser.alarms.onAlarm.addListener((alarm) => {
  void ready.then(() => onDeadlineAlarm(alarm.name));
});

// Clear recording state when the active frame navigates away: the content script
// (and any in-flight MediaRecorder) is destroyed, so the orchestrator must not
// keep believing the tab is recording.
browser.webNavigation.onCommitted.addListener((details) => {
  void ready.then(() => {
    onFrameNavigated(details.tabId, details.frameId);
  });
});

// --- Hotkey: record-toggle ---
// Same logic as the popup button: stop / disarm / start-now / arm, decided from
// the tab state. The listener lives in the background, so it works with the popup
// closed.
browser.commands.onCommand.addListener(async (command) => {
  if (command !== 'record-toggle') return;
  await ready;

  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) {
    logger.warn('record-toggle: no active tab');
    return;
  }

  const result = await toggleRecording(tab.id);
  if (!result.ok) logger.warn('record-toggle failed:', result.error);
});
