// Runs in MAIN world at document_start (declared in manifest with "world": "MAIN").
// Has no access to browser.* APIs. Communicates with the ISOLATED content script
// via window.postMessage.
import { createLogger, setVerbose } from '../shared/Logger';
import { onPageCommand, PageCapture } from './PageCapture';

(() => {
  type Flag = { __tabAudioRecorderHookLoaded?: boolean };
  if ((window as unknown as Flag).__tabAudioRecorderHookLoaded) return;
  (window as unknown as Flag).__tabAudioRecorderHookLoaded = true;

  const logger = createLogger('AudioContextHook');
  const taps = new WeakMap<AudioContext, MediaStreamAudioDestinationNode>();
  const allContexts = new Set<AudioContext>();
  const mirroredOutputs = new WeakMap<AudioNode, Set<number>>();
  const connectionCounts = new WeakMap<BaseAudioContext, number>();

  function removeOutputs(node: AudioNode, output?: number): void {
    const outputs = mirroredOutputs.get(node);
    if (!outputs) return;
    const removed = output === undefined ? outputs.size : Number(outputs.delete(output));
    if (output === undefined) outputs.clear();
    connectionCounts.set(node.context, (connectionCounts.get(node.context) ?? 0) - removed);
  }

  function getTap(ctx: AudioContext): MediaStreamAudioDestinationNode {
    let tap = taps.get(ctx);
    if (!tap) {
      tap = ctx.createMediaStreamDestination();
      taps.set(ctx, tap);
    }
    return tap;
  }

  // Mirror every connection to a destination node into our per-context tap.
  // This must run before any page script creates and connects nodes -- document_start guarantees that.
  const OrigConnect = AudioNode.prototype.connect;
  const OrigDisconnect = AudioNode.prototype.disconnect;
  const apply = (fn: unknown, self: unknown, args: unknown[]): unknown =>
    (fn as (...a: unknown[]) => unknown).apply(self, args);

  type ConnectFn = (
    this: AudioNode,
    target: AudioNode | AudioParam,
    output?: number,
    input?: number,
  ) => AudioNode | void;
  const wrappedConnect: ConnectFn = function (this, target, output, input) {
    const args: unknown[] = [target];
    if (output !== undefined) args.push(output);
    if (input !== undefined) args.push(input);
    const result = apply(OrigConnect, this, args);
    try {
      if (target instanceof AudioDestinationNode) {
        const tap = getTap(target.context as AudioContext);
        // Preserve `output` index so split graphs (e.g. ChannelSplitter pipes
        // separate outputs to destination) mirror the right channel. Tap input
        // is always 0 (MediaStreamAudioDestinationNode has a single input).
        const tapArgs: unknown[] = [tap];
        if (output !== undefined) tapArgs.push(output);
        apply(OrigConnect, this, tapArgs);
        let outputs = mirroredOutputs.get(this);
        if (!outputs) {
          outputs = new Set();
          mirroredOutputs.set(this, outputs);
        }
        const index = output ?? 0;
        // Repeated connections to the same output/input are idempotent.
        if (!outputs.has(index)) {
          outputs.add(index);
          connectionCounts.set(this.context, (connectionCounts.get(this.context) ?? 0) + 1);
          joinRecording(target.context as AudioContext);
        }
      }
    } catch {
      // Mirroring must never break the page audio graph.
    }
    return result as AudioNode | void;
  };
  (AudioNode.prototype as unknown as { connect: ConnectFn }).connect = wrappedConnect;

  // Mirror disconnects so dynamic graphs (DAWs, sequencers) keep recording
  // in sync with what the user is actually hearing.
  type DisconnectFn = (this: AudioNode, ...args: unknown[]) => void;
  const wrappedDisconnect: DisconnectFn = function (this, ...args) {
    apply(OrigDisconnect, this, args);
    const first = args[0];
    if (args.length === 0) removeOutputs(this);
    else if (typeof first === 'number') removeOutputs(this, first);
    else if (first instanceof AudioDestinationNode)
      removeOutputs(this, typeof args[1] === 'number' ? args[1] : undefined);
    try {
      // Cases that already cover the tap implicitly:
      //   disconnect()                      -- removes all outgoing, including tap
      //   disconnect(outputNumber)          -- removes everything from that output, including tap
      // Cases that need an explicit mirror:
      //   disconnect(destination[, output[, input]])
      if (first instanceof AudioDestinationNode) {
        const tap = taps.get(first.context as AudioContext);
        if (tap) {
          const mirrorArgs: unknown[] = [tap];
          if (typeof args[1] === 'number') mirrorArgs.push(args[1]);
          // Skip args[2] (input index) -- tap only has input 0.
          apply(OrigDisconnect, this, mirrorArgs);
        }
      }
    } catch {
      // Never break the page audio graph.
    }
  };
  (AudioNode.prototype as unknown as { disconnect: DisconnectFn }).disconnect = wrappedDisconnect;

  function wrapCtor<T extends typeof AudioContext>(Original: T): T {
    function Wrapped(this: AudioContext, ...args: unknown[]) {
      const target = (new.target ?? Wrapped) as unknown as new (...a: unknown[]) => AudioContext;
      const instance = Reflect.construct(Original, args, target) as AudioContext;
      allContexts.add(instance);
      instance.addEventListener('statechange', () => joinRecording(instance));
      return instance;
    }
    Wrapped.prototype = Original.prototype;
    Object.setPrototypeOf(Wrapped, Original);
    return Wrapped as unknown as T;
  }

  if (typeof AudioContext === 'function') {
    (window as { AudioContext: typeof AudioContext }).AudioContext = wrapCtor(AudioContext);
  }
  type WebkitWin = { webkitAudioContext?: typeof AudioContext };
  const w = window as unknown as WebkitWin;
  if (typeof w.webkitAudioContext === 'function') {
    w.webkitAudioContext = wrapCtor(w.webkitAudioContext);
  }

  const ARM_POLL_MS = 50;
  const recorded = new Set<AudioContext>();
  const capture = new PageCapture('WA_', () => recorded.clear());
  let disarm: (() => void) | null = null;

  function connectedContexts(): AudioContext[] {
    for (const ctx of allContexts) {
      if (ctx.state === 'closed') allContexts.delete(ctx);
    }
    // Running alone does not imply a graph connected to the speaker output.
    // Connections establish eligibility, not proof that the signal is non-silent.
    return [...allContexts].filter(
      (ctx) => ctx.state === 'running' && (connectionCounts.get(ctx) ?? 0) > 0,
    );
  }

  /** Mix an eligible context into the running recording, if there is one. */
  function joinRecording(ctx: AudioContext): void {
    if (!capture.recorder || recorded.has(ctx) || !connectedContexts().includes(ctx)) return;
    recorded.add(ctx);
    logger.debug('Capture target', JSON.stringify(describeContext(ctx)));
    // A copy, so releasing the capture does not stop the tap's own track.
    capture.recorder.attach(getTap(ctx).stream.clone());
  }

  function describeContext(ctx: AudioContext): Record<string, unknown> {
    return {
      state: ctx.state,
      currentTime: ctx.currentTime,
      sampleRate: ctx.sampleRate,
      outputConnections: connectionCounts.get(ctx) ?? 0,
    };
  }

  /** Meter a context's output; the returned function tells whether it has carried sound lately. */
  function meter(ctx: AudioContext): () => boolean {
    const analyser = new AnalyserNode(ctx, { fftSize: 32768 });
    ctx.createMediaStreamSource(getTap(ctx).stream).connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    return (): boolean => {
      analyser.getFloatTimeDomainData(samples);
      return samples.some((value) => value !== 0);
    };
  }

  // Pages often connect a context long before it makes a sound, or never use it
  // for the audio the user wants. Waiting for a signal keeps an armed tab from
  // recording that silence.
  function arm(bitrate: number, id: string): void {
    disarm?.();
    capture.captureId = id;
    const meters = new Map<AudioContext, () => boolean>();
    const timer = setInterval(() => {
      for (const ctx of connectedContexts()) {
        const audible = meters.get(ctx) ?? meter(ctx);
        meters.set(ctx, audible);
        if (!audible()) continue;
        disarm?.();
        capture.reply('ARM_FIRED', { ...beginCapture(bitrate, id) });
        return;
      }
    }, ARM_POLL_MS);
    disarm = (): void => {
      clearInterval(timer);
      disarm = null;
    };
  }

  function beginCapture(bitrate: number, id: string): { ok: true } | { ok: false; error: string } {
    if (capture.recorder) return { ok: false, error: 'Already recording' };
    const contexts = connectedContexts();
    if (!contexts[0]) {
      return { ok: false, error: 'No running AudioContext connected to the audio output' };
    }
    try {
      capture.begin(id, bitrate, contexts[0].sampleRate);
      contexts.forEach(joinRecording);
      return { ok: true };
    } catch (err) {
      capture.abort();
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  onPageCommand((command) => {
    if (typeof command.verboseLogging === 'boolean') setVerbose(command.verboseLogging);
    if (
      ['WA_STOP', 'WA_ABORT', 'WA_DISARM'].includes(command.type ?? '') &&
      command.captureId !== capture.captureId
    )
      return;
    if (command.type === 'WA_CHUNK_ACK') {
      capture.acknowledge(command);
    } else if (command.type === 'WA_PROBE') {
      logger.debug('Context probe', JSON.stringify([...allContexts].map(describeContext)));
      capture.reply('PROBE_RESULT', { playing: connectedContexts().length > 0 });
    } else if (command.type === 'WA_START') {
      const id = command.captureId ?? '';
      capture.reply('STARTED', { captureId: id, ...beginCapture(command.bitrate ?? 128_000, id) });
    } else if (command.type === 'WA_STOP') {
      void capture.stop();
    } else if (command.type === 'WA_ARM') {
      arm(command.bitrate ?? 128_000, command.captureId ?? '');
    } else if (command.type === 'WA_DISARM') {
      disarm?.();
    } else if (command.type === 'WA_ABORT') {
      disarm?.();
      capture.abort();
    }
  });
})();
