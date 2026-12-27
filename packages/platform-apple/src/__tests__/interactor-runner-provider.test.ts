import { bindTestCommandHost, createLiveTestHostEnvironment } from '@agent-device/test-kit';
import type {
  Interactor,
  RunnerContext,
  SnapshotResult,
  SnapshotRuntimeResult,
} from '@agent-device/contracts/interactor-types';
import { AppError } from '@agent-device/kernel/errors';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { IOS_SIMULATOR, MACOS_DEVICE } from './device-fixtures.ts';
import type { AppleRunnerProvider } from '@agent-device/apple-runner';
import { createAppleInteractor } from '../interactor.ts';
import { createAppleRunnerRuntime } from '../runner-runtime.ts';
import {
  recordingRunnerProvider,
  runnerResultFor,
  singlePointerPanPlan,
  type RecordedRunnerCall,
} from './recording-runner-provider.ts';

bindTestCommandHost();

function presentedSnapshot(result: SnapshotRuntimeResult): SnapshotResult {
  if ('stage' in result) throw new Error('Apple runner snapshot must be presented');
  return result;
}

// Every Interactor method must either ride the injected runner transport or
// fail fast as a local-tooling method the provider composes itself. The two
// tables below partition the surface; the partition test keeps them total, so
// a new Interactor method fails loudly here until it is classified.
const RUNNER_TRANSPORT_METHODS: Record<
  string,
  { invoke: (interactor: Interactor) => Promise<unknown>; runnerCommand: string }
> = {
  tap: { invoke: (i) => i.tap(10, 20), runnerCommand: 'tap' },
  pressPoint: {
    invoke: (i) =>
      i.pressPoint!(
        { x: 10, y: 20 },
        {
          count: 1,
          intervalMs: 0,
          holdMs: 0,
          jitterPx: 0,
          doubleTap: false,
          button: 'primary',
        },
      ),
    runnerCommand: 'tap',
  },
  tapElementSelector: {
    invoke: (i) => i.tapElementSelector!({ key: 'label', value: 'Go' }),
    runnerCommand: 'tap',
  },
  doubleTap: { invoke: (i) => i.doubleTap!(10, 20), runnerCommand: 'sequence' },
  longPress: { invoke: (i) => i.longPress(10, 20, 600), runnerCommand: 'longPress' },
  appState: { invoke: (i) => i.appState!(), runnerCommand: 'appState' },
  focus: { invoke: (i) => i.focus(10, 20), runnerCommand: 'tap' },
  type: { invoke: (i) => i.type('hi'), runnerCommand: 'type' },
  fill: { invoke: (i) => i.fill(10, 20, 'hi'), runnerCommand: 'type' },
  scroll: { invoke: (i) => i.scroll('down'), runnerCommand: 'scroll' },
  performGesture: {
    invoke: (i) => i.performGesture!(singlePointerPanPlan()),
    runnerCommand: 'gesture',
  },
  gestureViewport: { invoke: (i) => i.gestureViewport!(), runnerCommand: 'gestureViewport' },
  snapshot: { invoke: (i) => i.snapshot(), runnerCommand: 'snapshot' },
  // Runner-routed for every provider-backed device: the macOS-helper branch is reachable only
  // for a local desktop/menubar surface, which a provider-owned mobile device never carries.
  readTextAtPoint: {
    invoke: (i) => i.readTextAtPoint!({ x: 10, y: 20 }),
    runnerCommand: 'readText',
  },
  findText: { invoke: (i) => i.findText!('Ready'), runnerCommand: 'findText' },
  back: { invoke: (i) => i.back(), runnerCommand: 'backInApp' },
  home: { invoke: (i) => i.home!(), runnerCommand: 'home' },
  setOrientation: { invoke: (i) => i.setOrientation('portrait'), runnerCommand: 'rotate' },
  appSwitcher: { invoke: (i) => i.appSwitcher!(), runnerCommand: 'appSwitcher' },
  actionButton: { invoke: (i) => i.actionButton!(), runnerCommand: 'actionButton' },
  volumeUp: { invoke: (i) => i.volumeUp!(), runnerCommand: 'volumeUp' },
  volumeDown: { invoke: (i) => i.volumeDown!(), runnerCommand: 'volumeDown' },
  lockScreen: { invoke: (i) => i.lockScreen!(), runnerCommand: 'lockScreen' },
  unlockScreen: { invoke: (i) => i.unlockScreen!(), runnerCommand: 'unlockScreen' },
  tvRemote: { invoke: (i) => i.tvRemote!('select'), runnerCommand: 'remotePress' },
  keyboardDismiss: { invoke: (i) => i.keyboardDismiss!(), runnerCommand: 'keyboardDismiss' },
  keyboardEnter: { invoke: (i) => i.keyboardEnter!(), runnerCommand: 'keyboardReturn' },
  keyboardPress: {
    invoke: (i) => i.keyboardPress!({ key: 'f', modifiers: ['command'] }),
    runnerCommand: 'keyboardPress',
  },
  voiceOver: { invoke: (i) => i.voiceOver!(), runnerCommand: 'voiceover' },
  keyboardStatus: { invoke: (i) => i.keyboardStatus!(), runnerCommand: 'keyboardStatus' },
  writeClipboard: { invoke: (i) => i.writeClipboard!('hi'), runnerCommand: 'pasteboardWrite' },
  // R59: same reading as `readTextAtPoint` — the macOS-helper branch is reachable only for a
  // local desktop surface, which a provider-owned mobile device never carries, so every
  // provider-backed alert leg rides the runner. Each spends one runner call when it succeeds.
  readAlert: { invoke: (i) => i.readAlert!(), runnerCommand: 'alert' },
  awaitAlert: { invoke: (i) => i.awaitAlert!(), runnerCommand: 'alert' },
  acceptAlert: { invoke: (i) => i.acceptAlert!(), runnerCommand: 'alert' },
  dismissAlert: { invoke: (i) => i.dismissAlert!(), runnerCommand: 'alert' },
};

const LOCAL_TOOL_METHODS: Record<string, (interactor: Interactor) => Promise<unknown>> = {
  open: (i) => i.open('com.example.app'),
  openDevice: (i) => i.openDevice(),
  close: (i) => i.close('com.example.app'),
  screenshot: (i) => i.screenshot('/dev/null'),
  readClipboard: (i) => i.readClipboard!(),
  setSetting: (i) => i.setSetting('wifi', 'on'),
  // `simctl ui ... content_size` is local Apple tooling like the write leg beside it, so a provider-owned
  // device has no way to answer a text-size read.
  readSetting: (i) => i.readSetting!('text-size'),
  // `simctl spawn notifyutil` is local Apple tooling, so a provider-owned device cannot shake.
  shake: (i) => i.shake!(),
  // The lock state is read with `simctl spawn notifyutil -g` too.
  lockScreenStatus: (i) => i.lockScreenStatus!(),
};

test('the runner/local partition covers the full provider-backed interactor surface', () => {
  const interactor = createAppleInteractor(
    IOS_SIMULATOR,
    {},
    createLiveTestHostEnvironment(),
    recordingRunnerProvider([]),
  );
  const classified = [
    ...Object.keys(RUNNER_TRANSPORT_METHODS),
    ...Object.keys(LOCAL_TOOL_METHODS),
  ].sort();
  assert.deepEqual(Object.keys(interactor).sort(), classified);
});

test('provider runtime binding preserves every shared runner interaction command and result', async () => {
  const localCalls: RecordedRunnerCall[] = [];
  const remoteCommands: Record<string, unknown>[] = [];
  const context = { appBundleId: 'com.example.app', requestId: 'http-parity' };
  const host = createLiveTestHostEnvironment();
  const local = createAppleInteractor(
    IOS_SIMULATOR,
    context,
    host,
    recordingRunnerProvider(localCalls),
  );
  const http = createAppleRunnerRuntime({
    device: IOS_SIMULATOR,
    host,
    provider: {
      hasLiveSession: () => true,
      runCommand: async (_device, command) => {
        remoteCommands.push(JSON.parse(JSON.stringify(command)));
        return runnerResultFor(command);
      },
    },
  });
  const remote = http.createInteractor(context);
  for (const [method, { invoke, runnerCommand }] of Object.entries(RUNNER_TRANSPORT_METHODS)) {
    localCalls.length = 0;
    remoteCommands.length = 0;
    const expected = await invoke(local);
    const actual = await invoke(remote);
    assert.ok(localCalls.length >= 1, `${method} never reached the runner`);
    assert.equal(localCalls[0]!.command.command, runnerCommand);
    assert.deepEqual(
      remoteCommands.map(({ commandId: _id, ...command }) => command),
      JSON.parse(
        JSON.stringify(localCalls.map(({ command: { commandId: _id, ...command } }) => command)),
      ),
      method,
    );
    assert.deepEqual(actual, expected, method);
  }
});

test('provider-backed interactor rejects local Apple tooling methods with a clear error', async () => {
  const interactor = createAppleInteractor(
    IOS_SIMULATOR,
    {},
    createLiveTestHostEnvironment(),
    recordingRunnerProvider([]),
  );
  for (const [method, invoke] of Object.entries(LOCAL_TOOL_METHODS)) {
    await assert.rejects(
      invoke(interactor),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === 'UNSUPPORTED_OPERATION' &&
        error.message.includes('provider session'),
      `${method} should reject as a local-tooling method`,
    );
  }
});

test('injected transport still resolves when the runner context carries a request id', async () => {
  const calls: RecordedRunnerCall[] = [];
  const runnerContext: RunnerContext = { requestId: 'req-42' };
  const interactor = createAppleInteractor(
    IOS_SIMULATOR,
    runnerContext,
    createLiveTestHostEnvironment(),
    recordingRunnerProvider(calls),
  );
  await interactor.tap(10, 20);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.options.requestId, 'req-42');
});

test('injected transport receives the active interaction cancellation signal', async () => {
  const calls: RecordedRunnerCall[] = [];
  const controller = new AbortController();
  const interactor = createAppleInteractor(
    IOS_SIMULATOR,
    { signal: controller.signal },
    createLiveTestHostEnvironment(),
    recordingRunnerProvider(calls),
  );

  await interactor.snapshot();

  assert.equal(calls[0]?.options.signal, controller.signal);
});

test('snapshot merges its per-call cancellation signal with the interaction context', async () => {
  const calls: RecordedRunnerCall[] = [];
  const contextController = new AbortController();
  const snapshotController = new AbortController();
  const interactor = createAppleInteractor(
    IOS_SIMULATOR,
    { signal: contextController.signal },
    createLiveTestHostEnvironment(),
    recordingRunnerProvider(calls),
  );

  await interactor.snapshot({ signal: snapshotController.signal });

  const signal = calls[0]?.options.signal;
  assert.ok(signal);
  snapshotController.abort();
  assert.equal(signal.aborted, true);
});

test('snapshot over the injected transport keeps the shared xctest result shape', async () => {
  const interactor = createAppleInteractor(
    IOS_SIMULATOR,
    {},
    createLiveTestHostEnvironment(),
    recordingRunnerProvider([]),
  );
  const result = presentedSnapshot(await interactor.snapshot());
  assert.equal(result.backend, 'xctest');
  assert.equal(result.nodes?.length, 2);
});

test('snapshot publishes runner presentation through the engine and drops its quality view', async () => {
  const interactor = createAppleInteractor(IOS_SIMULATOR, {}, createLiveTestHostEnvironment(), {
    hasLiveSession: () => true,
    runCommand: async () => ({
      nodes: [
        {
          index: 0,
          depth: 0,
          type: 'Application',
          label: 'App',
          rect: { x: 0, y: 0, width: 390, height: 844 },
        },
        {
          index: 1,
          depth: 1,
          parentIndex: 0,
          type: 'Table',
          label: 'Settings',
          rect: { x: 0, y: 40, width: 390, height: 804 },
        },
        {
          index: 2,
          depth: 2,
          parentIndex: 1,
          type: 'Cell',
          label: 'General',
          rect: { x: 16, y: 80, width: 358, height: 52 },
        },
        {
          index: 3,
          depth: 3,
          parentIndex: 2,
          type: 'Button',
          label: 'General',
          rect: { x: 16, y: 80, width: 358, height: 52 },
          hittable: true,
        },
        {
          index: 4,
          depth: 4,
          parentIndex: 3,
          type: 'StaticText',
          label: 'General',
          rect: { x: 16, y: 80, width: 358, height: 52 },
        },
      ],
      truncated: false,
      snapshotQuality: { state: 'healthy', backend: 'tree' },
      qualityPayload: {
        nodes: [
          {
            index: 0,
            type: 'Application',
            label: 'App',
            rect: { x: 0, y: 0, width: 390, height: 844 },
          },
        ],
        truncated: false,
        scope: null,
      },
    }),
  });

  const result = presentedSnapshot(await interactor.snapshot({ interactiveOnly: true }));

  assert.deepEqual(
    result.nodes?.map((node) => node.type),
    ['Application', 'Table', 'Cell'],
  );
  assert.equal('qualityPayload' in result, false);
});

test('a message-less runner capture leaves its disclosures to the verdict', async () => {
  const coverage = { read: 12, candidates: 19, truncated: 0, blocked: false };
  const interactor = createAppleInteractor(IOS_SIMULATOR, {}, createLiveTestHostEnvironment(), {
    hasLiveSession: () => true,
    runCommand: async () => ({
      ...runnerResultFor({ command: 'snapshot' }),
      snapshotQuality: {
        state: 'healthy',
        backend: 'tree',
        customActions: coverage,
        collapsedLeafIndexes: [1],
      },
    }),
  });

  const result = presentedSnapshot(await interactor.snapshot());

  assert.equal('warnings' in result, false);
  assert.deepEqual(result.quality?.customActions, coverage);
  assert.deepEqual(result.quality?.collapsedLeafIndexes, [1]);
});

test('a runner system-surface capture carries provenance without duplicating the disclosure warning', async () => {
  const systemSurface = { bundleId: 'com.apple.SafariViewService', kind: 'web-auth' } as const;
  const interactor = createAppleInteractor(IOS_SIMULATOR, {}, createLiveTestHostEnvironment(), {
    hasLiveSession: () => true,
    runCommand: async () => ({
      ...runnerResultFor({ command: 'snapshot' }),
      systemSurface,
    }),
  });

  const result = presentedSnapshot(await interactor.snapshot());

  assert.deepEqual(result.systemSurface, systemSurface);
  assert.equal('warnings' in result, false);
});

test('macOS app snapshots preserve runner nodes outside the iOS presentation engine', async () => {
  const nodes = [{ index: 0, type: 'Other', value: 'checkbox, unchecked' }];
  const interactor = createAppleInteractor(MACOS_DEVICE, {}, createLiveTestHostEnvironment(), {
    hasLiveSession: () => true,
    runCommand: async () => ({ nodes }),
  });

  const result = presentedSnapshot(await interactor.snapshot({ interactiveOnly: true }));

  assert.deepEqual(result.nodes, nodes);
});

test('snapshot reports typed runner presentation failures', async () => {
  const interactor = createAppleInteractor(IOS_SIMULATOR, {}, createLiveTestHostEnvironment(), {
    hasLiveSession: () => true,
    runCommand: async () => ({ nodes: [{ index: 0, type: 'Application' }] }),
  });

  await assert.rejects(interactor.snapshot(), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, 'COMMAND_FAILED');
    assert.deepEqual(error.details, { reason: 'missing-viewport', field: 'viewport' });
    return true;
  });
});

test('sparse runner payloads with no viewport fail before publishing actionable nodes', async () => {
  const interactor = createAppleInteractor(IOS_SIMULATOR, {}, createLiveTestHostEnvironment(), {
    hasLiveSession: () => true,
    runCommand: async () => ({
      nodes: [
        { index: 0, type: 'Application', label: 'App' },
        {
          index: 1,
          parentIndex: 0,
          type: 'Button',
          label: 'Escaped action',
          rect: { x: 10, y: 10, width: 80, height: 40 },
          hittable: true,
        },
      ],
      truncated: true,
      snapshotQuality: {
        state: 'sparse',
        backend: 'tree',
        reason: 'no usable snapshot backend',
        reasonCode: 'sparse-tree',
      },
      systemSurface: { bundleId: 'com.apple.SafariViewService', kind: 'web-auth' },
    }),
  });

  await assert.rejects(interactor.snapshot(), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, 'COMMAND_FAILED');
    assert.equal(error.details?.reason, 'missing-viewport');
    // The wire verdict and the registry-trusted surface travel with the refusal, so the caller
    // learns which backend was asked and what was on screen instead of a bare engine invariant.
    assert.deepEqual(error.details?.snapshotQuality, {
      state: 'sparse',
      backend: 'tree',
      reason: 'no usable snapshot backend',
      reasonCode: 'sparse-tree',
    });
    assert.match(
      String(error.details?.hint),
      /com\.apple\.SafariViewService hosts the surface presented over the app/,
    );
    return true;
  });
});

test('snapshot rejects a scoped quality payload at the runner boundary', async () => {
  const interactor = createAppleInteractor(IOS_SIMULATOR, {}, createLiveTestHostEnvironment(), {
    hasLiveSession: () => true,
    runCommand: async () => ({
      nodes: [{ index: 0, type: 'Application', rect: { x: 0, y: 0, width: 390, height: 844 } }],
      qualityPayload: { nodes: [], truncated: false, scope: 'Settings' },
    }),
  });

  await assert.rejects(
    interactor.snapshot(),
    (error: unknown) =>
      error instanceof AppError &&
      error.code === 'COMMAND_FAILED' &&
      error.details?.reason === 'invalid-quality-payload',
  );
});

test('snapshot accepts only structured healthy empty scope results', async () => {
  const healthyEmptyProvider: AppleRunnerProvider = {
    hasLiveSession: () => true,
    runCommand: async () => ({
      nodes: [],
      snapshotQuality: { state: 'healthy', backend: 'tree' },
    }),
  };
  const interactor = createAppleInteractor(
    IOS_SIMULATOR,
    {},
    createLiveTestHostEnvironment(),
    healthyEmptyProvider,
  );

  const scoped = presentedSnapshot(await interactor.snapshot({ scope: 'missing' }));
  assert.deepEqual(scoped.nodes, []);
  assert.equal(scoped.backend, 'xctest');
  assert.equal(scoped.quality?.state, 'healthy');
  await assert.rejects(
    interactor.snapshot(),
    (error: unknown) =>
      error instanceof AppError &&
      error.code === 'COMMAND_FAILED' &&
      error.message === 'XCTest snapshot returned 0 nodes on iOS simulator.',
  );

  const legacyEmpty = createAppleInteractor(IOS_SIMULATOR, {}, createLiveTestHostEnvironment(), {
    hasLiveSession: () => true,
    runCommand: async () => ({ nodes: [] }),
  });
  await assert.rejects(legacyEmpty.snapshot({ scope: 'missing' }), {
    code: 'COMMAND_FAILED',
  });
});

test('scoped modal capture admits complete unscoped evidence without inventing a verdict', async () => {
  const note = { code: 'regular-geometry-clipped', clippedNodeCount: 1, droppedNodeCount: 1 };
  const qualityPayload = {
    nodes: [
      { index: 0, type: 'Alert', label: 'Tracking', rect: { x: 0, y: 0, width: 320, height: 240 } },
    ],
    truncated: false,
  };
  const capture = (wire: Record<string, unknown>) =>
    createAppleInteractor(IOS_SIMULATOR, {}, createLiveTestHostEnvironment(), {
      hasLiveSession: () => true,
      runCommand: async () => wire,
    });
  const wire = {
    nodes: [],
    presentedSurface: 'presented',
    qualityPayload,
    snapshotQualityNotes: [note],
  };
  const scoped = presentedSnapshot(await capture(wire).snapshot({ scope: 'missing' }));
  assert.deepEqual(scoped.nodes, []);
  assert.equal(scoped.quality, undefined);
  assert.deepEqual(scoped.qualityNotes, [note]);
  for (const rejected of [
    { ...wire, qualityPayload: undefined },
    { ...wire, qualityPayload: { ...qualityPayload, nodes: [] } },
    { ...wire, qualityPayload: { ...qualityPayload, truncated: true } },
    { ...wire, snapshotQuality: { state: 'sparse', backend: 'tree' } },
    { ...wire, presentedSurface: undefined },
  ]) {
    await assert.rejects(capture(rejected).snapshot({ scope: 'missing' }), {
      code: 'COMMAND_FAILED',
    });
  }
  await assert.rejects(capture(wire).snapshot(), { code: 'COMMAND_FAILED' });
});

test('snapshot warns about a SpringBoard overlay without replacing the app tree', async () => {
  const interactor = createAppleInteractor(IOS_SIMULATOR, {}, createLiveTestHostEnvironment(), {
    hasLiveSession: () => true,
    runCommand: async () => ({
      nodes: [
        {
          index: 0,
          type: 'Application',
          label: 'App',
          rect: { x: 0, y: 0, width: 390, height: 844 },
        },
      ],
      springboardOverlay: true,
    }),
  });
  const snap = presentedSnapshot(await interactor.snapshot());
  assert.equal(snap.nodes?.[0]?.label, 'App');
  assert.equal(snap.systemSurface, undefined);
  assert.equal(
    snap.warnings?.some((warning) => warning.includes('open --surface springboard')),
    true,
  );
});

// #1634 P2: the backend pin must actually reach the wire — the daemon test
// stops at the dispatch context and the Swift test starts at the parsed
// command, so this is the assertion that fails if the interactor stops
// forwarding preferredBackend into the emitted RunnerCommand.
test('snapshot forwards either forceable preferredBackend into the emitted runner command', async () => {
  const calls: RecordedRunnerCall[] = [];
  const interactor = createAppleInteractor(
    IOS_SIMULATOR,
    {},
    createLiveTestHostEnvironment(),
    recordingRunnerProvider(calls),
  );

  await interactor.snapshot({ preferredBackend: 'tree' });
  await interactor.snapshot();

  const snapshots = calls.filter((call) => call.command.command === 'snapshot');
  assert.equal(snapshots.length, 2);
  assert.equal(snapshots[0]?.command.preferredBackend, 'tree');
  assert.equal(snapshots[1]?.command.preferredBackend, undefined);
});

test('app-scoped reads inherit the bound target and preserve explicit overrides', async () => {
  const calls: RecordedRunnerCall[] = [];
  const interactor = createAppleInteractor(
    IOS_SIMULATOR,
    { appBundleId: 'com.example.bound' },
    createLiveTestHostEnvironment(),
    recordingRunnerProvider(calls),
  );
  const reads = [
    (appBundleId?: string) => interactor.findText!('Ready', { appBundleId }),
    (appBundleId?: string) => interactor.readTextAtPoint!({ x: 10, y: 20 }, { appBundleId }),
    (appBundleId?: string) => interactor.readAlert!({ appBundleId }),
    (appBundleId?: string) => interactor.awaitAlert!({ appBundleId }),
    (appBundleId?: string) => interactor.acceptAlert!({ appBundleId }),
    (appBundleId?: string) => interactor.dismissAlert!({ appBundleId }),
  ];
  for (const read of reads) {
    await read();
    assert.equal(calls.at(-1)?.command.appBundleId, 'com.example.bound');
    await read('com.example.override');
    assert.equal(calls.at(-1)?.command.appBundleId, 'com.example.override');
  }
});

test('VoiceOver returns the enabled state and observed speech', async () => {
  const calls: RecordedRunnerCall[] = [];
  const voiceover = { enabled: true, speech: 'Save' };
  const interactor = createAppleInteractor(
    IOS_SIMULATOR,
    { appBundleId: 'com.example.app' },
    createLiveTestHostEnvironment(),
    recordingRunnerProvider(calls, { voiceover }),
  );
  assert.deepEqual(await interactor.voiceOver!(), voiceover);
  assert.equal(calls[0]?.command.appBundleId, 'com.example.app');
});

test('VoiceOver omits speech when disabled or no utterance is available', async () => {
  for (const voiceover of [{ enabled: false, speech: 'Stale' }, { enabled: true }]) {
    const interactor = createAppleInteractor(
      IOS_SIMULATOR,
      { appBundleId: 'com.example.app' },
      createLiveTestHostEnvironment(),
      recordingRunnerProvider([], { voiceover }),
    );
    assert.deepEqual(await interactor.voiceOver!(), { enabled: voiceover.enabled });
  }
});

test('VoiceOver rejects incomplete runner replies', async () => {
  const interactor = createAppleInteractor(
    IOS_SIMULATOR,
    { appBundleId: 'com.example.app' },
    createLiveTestHostEnvironment(),
    recordingRunnerProvider([], { voiceover: {} }),
  );
  await assert.rejects(interactor.voiceOver!(), { code: 'COMMAND_FAILED' });
});
