import fs from 'node:fs';
import path from 'node:path';
import type { DeviceInventoryRequest } from '@agent-device/device-selection/dispatch-resolve';
import type { AppleRunnerProvider } from '@agent-device/apple-runner';
import { buildGesturePlan } from '@agent-device/gestures/gesture-plan';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import { type ProviderScenarioTranscript, createProviderTranscript } from './transcript.ts';
import {
  createDemoIosApp,
  PROVIDER_SCENARIO_IOS_REINSTALL_DEVICE,
  PROVIDER_SCENARIO_IOS_SIMULATOR,
} from './fixtures.ts';
import { createProviderScenarioHarness, type ProviderScenarioHarness } from './harness.ts';
import {
  createAppleRunnerProviderFromTranscript,
  createRecordingAppleToolProvider,
  simctlListDevicesResult,
  type FlatToolCall,
} from './providers.ts';

type IosSettingsWorld = {
  daemon: ProviderScenarioHarness;
  appleTool: { calls: FlatToolCall[] };
  runnerTranscript: ProviderScenarioTranscript;
  inventoryRequests: DeviceInventoryRequest[];
  appPath: string;
  close: () => Promise<void>;
};

const IOS_SETTINGS_VIEWPORT = { x: 0, y: 0, width: 393, height: 852 } as const;

export async function createIosSettingsWorld(): Promise<IosSettingsWorld> {
  const { tempRoot, appPath } = createDemoIosApp('agent-device-provider-scenario-ios-deploy-');
  const appGroupDir = path.join(tempRoot, 'app-group-shared');
  fs.mkdirSync(path.join(appGroupDir, 'Library'), { recursive: true });
  fs.writeFileSync(path.join(appGroupDir, 'Library', 'state.json'), '{"ok":true}');
  const inventoryRequests: DeviceInventoryRequest[] = [];
  const runnerTranscript = createProviderTranscript([
    {
      command: 'ios.runner.uptime',
      deviceId: PROVIDER_SCENARIO_IOS_SIMULATOR.id,
      platform: 'apple',
      request: { command: 'uptime' },
      result: { uptimeMs: 42 },
    },
    // The scripted simulator runs no app process, so every `open` observes it `unobservable` and
    // the first capture after it settles over a quiet pair of reads: `capture settings snapshot`
    // and `refresh snapshot after install` each take the extra read below.
    runnerSnapshot(),
    runnerSnapshot(),
    runnerSnapshot(),
    {
      command: 'ios.runner.tap',
      deviceId: PROVIDER_SCENARIO_IOS_SIMULATOR.id,
      platform: 'apple',
      request: {
        command: 'tap',
        x: 196,
        y: 122,
        coordinateTapTextInputEvidence: {
          targetBundleId: 'com.apple.Preferences',
          point: { x: 196, y: 122 },
          textInputRects: [],
        },
        synthesized: true,
        appBundleId: 'com.apple.Preferences',
      },
      result: { tapped: true },
    },
    runnerSnapshot(),
    runnerGestureViewport(),
    {
      command: 'ios.runner.gesture',
      deviceId: PROVIDER_SCENARIO_IOS_SIMULATOR.id,
      platform: 'apple',
      request: {
        command: 'gesture',
        gesturePlan: buildGesturePlan(
          { intent: 'pinch', origin: { x: 196, y: 122 }, scale: 0.8 },
          IOS_SETTINGS_VIEWPORT,
        ),
        appBundleId: 'com.apple.Preferences',
      },
      result: { pinched: true },
    },
    runnerGestureViewport(true),
    {
      command: 'ios.runner.gesture',
      deviceId: PROVIDER_SCENARIO_IOS_SIMULATOR.id,
      platform: 'apple',
      request: {
        command: 'gesture',
        gesturePlan: buildGesturePlan(
          {
            intent: 'pan',
            origin: { x: 196, y: 122 },
            delta: { x: 80, y: 0 },
            durationMs: 500,
          },
          IOS_SETTINGS_VIEWPORT,
        ),
        appBundleId: 'com.apple.Preferences',
      },
      result: { dragged: true },
    },
    runnerGestureViewport(),
    {
      command: 'ios.runner.gesture',
      deviceId: PROVIDER_SCENARIO_IOS_SIMULATOR.id,
      platform: 'apple',
      request: {
        command: 'gesture',
        gesturePlan: buildGesturePlan(
          { intent: 'fling', direction: 'right', origin: { x: 196, y: 122 }, distance: 180 },
          IOS_SETTINGS_VIEWPORT,
        ),
        appBundleId: 'com.apple.Preferences',
      },
      result: { flung: true },
    },
    runnerGestureViewport(),
    {
      command: 'ios.runner.gesture',
      deviceId: PROVIDER_SCENARIO_IOS_SIMULATOR.id,
      platform: 'apple',
      request: {
        command: 'gesture',
        gesturePlan: buildGesturePlan(
          { intent: 'rotate', origin: { x: 196, y: 122 }, degrees: 35 },
          IOS_SETTINGS_VIEWPORT,
        ),
        appBundleId: 'com.apple.Preferences',
      },
      result: { rotated: true },
    },
    runnerGestureViewport(),
    {
      command: 'ios.runner.gesture',
      deviceId: PROVIDER_SCENARIO_IOS_SIMULATOR.id,
      platform: 'apple',
      request: {
        command: 'gesture',
        gesturePlan: buildGesturePlan(
          {
            intent: 'transform',
            origin: { x: 196, y: 122 },
            delta: { x: 40, y: -20 },
            scale: 1.5,
            degrees: 35,
            durationMs: 700,
          },
          IOS_SETTINGS_VIEWPORT,
        ),
        appBundleId: 'com.apple.Preferences',
      },
      result: { transformed: true },
    },
    // `is visible label=General` answered from a direct `querySelector` here until R37 retired
    // that shortcut; it now resolves through the bound capture like every other predicate, so it
    // consumes a snapshot and issues no runner query at all. The second snapshot is
    // `find attrs by label`. This transcript is the scripted proof that the bypass is gone: an
    // unexpected `querySelector` would fail the scenario rather than pass unnoticed.
    runnerSnapshot(),
    runnerSnapshot(),
    {
      command: 'ios.runner.findText',
      deviceId: PROVIDER_SCENARIO_IOS_SIMULATOR.id,
      platform: 'apple',
      request: {
        command: 'findText',
        text: 'General',
        appBundleId: 'com.apple.Preferences',
      },
      result: { found: true },
    },
    {
      command: 'ios.runner.backInApp',
      deviceId: PROVIDER_SCENARIO_IOS_SIMULATOR.id,
      platform: 'apple',
      request: { command: 'backInApp', appBundleId: 'com.apple.Preferences' },
      result: { backed: true },
    },
    {
      command: 'ios.runner.pasteboardWrite',
      deviceId: PROVIDER_SCENARIO_IOS_SIMULATOR.id,
      platform: 'apple',
      request: { command: 'pasteboardWrite', text: 'runner otp 246810' },
      result: { message: 'pasteboard written' },
    },
    {
      command: 'ios.runner.keyboardDismiss',
      deviceId: PROVIDER_SCENARIO_IOS_SIMULATOR.id,
      platform: 'apple',
      request: { command: 'keyboardDismiss', appBundleId: 'com.apple.Preferences' },
      result: { dismissed: true },
    },
    {
      command: 'ios.runner.keyboardStatus',
      deviceId: PROVIDER_SCENARIO_IOS_SIMULATOR.id,
      platform: 'apple',
      request: { command: 'keyboardStatus', appBundleId: 'com.apple.Preferences' },
      result: {
        message: 'keyboardStatus',
        visible: true,
        keyboardReturnKey: 'search',
        keyboardReturnKeyLabel: 'Search',
      },
    },
  ]);
  let clipboardText = '';
  const scriptedRunner = createAppleRunnerProviderFromTranscript(runnerTranscript, 'ios.runner');
  // The simulator's pasteboard is one cell: the runner writes it and `simctl pbpaste` reads it back.
  const appleRunnerProvider: AppleRunnerProvider = {
    ...scriptedRunner,
    runCommand: async (device, command, options) => {
      const result = await scriptedRunner.runCommand(device, command, options);
      if (command.command === 'pasteboardWrite') clipboardText = command.text ?? '';
      return result;
    },
  };
  const appleTool = createRecordingAppleToolProvider({
    plist: {
      readJson: async (plistPath) => {
        if (plistPath === path.join(appPath, 'Info.plist')) {
          return {
            CFBundleIdentifier: 'com.example.demo',
            CFBundleDisplayName: 'Demo',
            CFBundleName: 'Demo',
          };
        }
        return null;
      },
    },
    simctl: async (args) => {
      if (args.join(' ') === 'pbpaste sim-1') {
        return { stdout: `${clipboardText}\n`, stderr: '', exitCode: 0 };
      }
      const listDevices = simctlListDevicesResult(
        args,
        'com.apple.CoreSimulator.SimRuntime.iOS-18-0',
        [{ name: 'iPhone 15', udid: 'sim-1' }],
      );
      if (listDevices) {
        return listDevices;
      }
      if (args.join(' ') === 'get_app_container sim-1 com.example.demo group.com.example.shared') {
        return { stdout: `${appGroupDir}\n`, stderr: '', exitCode: 0 };
      }
      if (args.join(' ') === 'listapps sim-1') {
        return {
          stdout:
            '{"com.apple.Maps":{"CFBundleDisplayName":"Maps"},"com.example.demo":{"CFBundleDisplayName":"Demo"}}\n',
          stderr: '',
          exitCode: 0,
        };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    },
  });

  const daemon = await createProviderScenarioHarness({
    appleRunnerProvider: () => appleRunnerProvider,
    appleToolProvider: () => appleTool.provider,
    deviceInventoryProvider: async (request) => {
      inventoryRequests.push({ ...request });
      return [PROVIDER_SCENARIO_IOS_SIMULATOR];
    },
  });
  let closed = false;
  return {
    daemon,
    appleTool,
    runnerTranscript,
    inventoryRequests,
    appPath,
    close: async () => {
      if (closed) return;
      closed = true;
      fs.rmSync(tempRoot, { recursive: true, force: true });
      await daemon.close();
    },
  };
}

type IosPhysicalReinstallWorld = {
  daemon: ProviderScenarioHarness;
  appleTool: { calls: FlatToolCall[] };
  appPath: string;
  close: () => Promise<void>;
};

type IosBottomTabsSnapshotWorld = {
  daemon: ProviderScenarioHarness;
  runnerTranscript: ProviderScenarioTranscript;
  close: () => Promise<void>;
};

export async function createIosBottomTabsSnapshotWorld(): Promise<IosBottomTabsSnapshotWorld> {
  const bottomTabsSnapshot = {
    command: 'ios.runner.snapshot',
    deviceId: PROVIDER_SCENARIO_IOS_SIMULATOR.id,
    platform: 'apple' as const,
    result: {
      nodes: bottomTabsContactSnapshotNodes(),
      truncated: false,
    },
  };
  // The snapshot is the first capture after an `unobservable` open, so it settles over a quiet pair.
  const runnerTranscript = createProviderTranscript([bottomTabsSnapshot, bottomTabsSnapshot]);
  const appleRunnerProvider = createAppleRunnerProviderFromTranscript(
    runnerTranscript,
    'ios.runner',
  );
  const appleTool = createRecordingAppleToolProvider({
    simctl: async (args) => {
      const listDevices = simctlListDevicesResult(
        args,
        'com.apple.CoreSimulator.SimRuntime.iOS-18-0',
        [{ name: 'iPhone 15', udid: 'sim-1' }],
      );
      if (listDevices) {
        return listDevices;
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    },
  });
  const daemon = await createProviderScenarioHarness({
    appleRunnerProvider: () => appleRunnerProvider,
    appleToolProvider: () => appleTool.provider,
    deviceInventoryProvider: async () => [PROVIDER_SCENARIO_IOS_SIMULATOR],
  });
  let closed = false;
  return {
    daemon,
    runnerTranscript,
    close: async () => {
      if (closed) return;
      closed = true;
      await daemon.close();
    },
  };
}

type IosSettledClickWorld = {
  daemon: ProviderScenarioHarness;
  runnerTranscript: ProviderScenarioTranscript;
  close: () => Promise<void>;
};

// Centre of the settled `General` cell (y=406, height 44): the point the click must tap.
export const IOS_SETTLED_CLICK_TAP = {
  command: 'tap',
  x: 201,
  y: 428,
  coordinateTapTextInputEvidence: {
    targetBundleId: 'com.apple.Preferences',
    point: { x: 201, y: 428 },
    textInputRects: [],
  },
  synthesized: true,
  appBundleId: 'com.apple.Preferences',
} as const;

export async function createIosSettledClickWorld(): Promise<IosSettledClickWorld> {
  // The list is still sliding in on the first read after open and rests 87 points lower on the
  // next two. The quiet-window loop must consume all three before the click resolves its target.
  const runnerTranscript = createProviderTranscript([
    generalCellSnapshot({ y: 319 }),
    generalCellSnapshot({ y: 406 }),
    generalCellSnapshot({ y: 406 }),
    {
      command: 'ios.runner.tap',
      deviceId: PROVIDER_SCENARIO_IOS_SIMULATOR.id,
      platform: 'apple',
      result: { tapped: true },
    },
  ]);
  const appleRunnerProvider = createAppleRunnerProviderFromTranscript(
    runnerTranscript,
    'ios.runner',
  );
  const appleTool = createRecordingAppleToolProvider({
    simctl: async (args) => {
      const listDevices = simctlListDevicesResult(
        args,
        'com.apple.CoreSimulator.SimRuntime.iOS-18-0',
        [{ name: 'iPhone 15', udid: 'sim-1' }],
      );
      if (listDevices) {
        return listDevices;
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    },
  });
  const daemon = await createProviderScenarioHarness({
    appleRunnerProvider: () => appleRunnerProvider,
    appleToolProvider: () => appleTool.provider,
    deviceInventoryProvider: async () => [PROVIDER_SCENARIO_IOS_SIMULATOR],
  });
  let closed = false;
  return {
    daemon,
    runnerTranscript,
    close: async () => {
      if (closed) return;
      closed = true;
      await daemon.close();
    },
  };
}

export async function createIosPhysicalReinstallWorld(): Promise<IosPhysicalReinstallWorld> {
  const appleTool = createRecordingAppleToolProvider({
    devicectl: async (args) => {
      if (args.includes('info') && args.includes('details')) {
        const jsonOutputIndex = args.indexOf('--json-output');
        const jsonPath = jsonOutputIndex >= 0 ? args[jsonOutputIndex + 1] : undefined;
        if (jsonPath) {
          fs.writeFileSync(
            jsonPath,
            JSON.stringify({
              result: {
                device: { connectionProperties: { tunnelState: 'connected' } },
              },
            }),
            'utf8',
          );
        }
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    },
  });
  const daemon = await createProviderScenarioHarness({
    appleToolProvider: () => appleTool.provider,
    deviceInventoryProvider: async () => [PROVIDER_SCENARIO_IOS_REINSTALL_DEVICE],
  });
  const { tempRoot, appPath } = createDemoIosApp(
    'agent-device-provider-scenario-ios-physical-deploy-',
  );
  let closed = false;
  return {
    daemon,
    appleTool,
    appPath,
    close: async () => {
      if (closed) return;
      closed = true;
      fs.rmSync(tempRoot, { recursive: true, force: true });
      await daemon.close();
    },
  };
}

/**
 * More Settings rows below the scripted cells. They make each tree a populated first screen, so the
 * first capture after `open` settles on one quiet pair instead of holding a sparse tree for a quiet
 * window.
 */
function settingsRows(firstIndex: number) {
  return ['Accessibility', 'Privacy', 'Battery', 'Wallpaper', 'Display'].map((label, row) => ({
    index: firstIndex + row,
    type: 'XCUIElementTypeCell',
    label,
    identifier: label,
    rect: { x: 16, y: 520 + row * 50, width: 360, height: 44 },
    enabled: true,
    hittable: true,
  }));
}

function runnerSnapshot() {
  return {
    command: 'ios.runner.snapshot',
    deviceId: PROVIDER_SCENARIO_IOS_SIMULATOR.id,
    platform: 'apple' as const,
    result: {
      nodes: [
        {
          index: 0,
          type: 'XCUIElementTypeCell',
          label: 'General',
          identifier: 'General',
          rect: { x: 16, y: 100, width: 360, height: 44 },
          enabled: true,
          hittable: true,
        },
        {
          index: 1,
          type: 'XCUIElementTypeApplication',
          label: 'Settings',
          identifier: 'com.apple.Preferences',
          rect: IOS_SETTINGS_VIEWPORT,
          enabled: true,
          hittable: true,
        },
        ...settingsRows(2),
      ],
      truncated: false,
    },
  };
}

function generalCellSnapshot(options: { y: number }) {
  return {
    command: 'ios.runner.snapshot',
    deviceId: PROVIDER_SCENARIO_IOS_SIMULATOR.id,
    platform: 'apple' as const,
    result: {
      nodes: [
        {
          index: 0,
          type: 'XCUIElementTypeApplication',
          label: 'Settings',
          identifier: 'com.apple.Preferences',
          rect: IOS_SETTINGS_VIEWPORT,
          enabled: true,
          hittable: true,
        },
        {
          index: 1,
          type: 'XCUIElementTypeCell',
          label: 'General',
          identifier: 'General',
          rect: { x: 16, y: options.y, width: 370, height: 44 },
          enabled: true,
          hittable: true,
        },
        ...settingsRows(2),
      ],
      truncated: false,
    },
  };
}

function runnerGestureViewport(includesKeyboard?: true) {
  return {
    command: 'ios.runner.gestureViewport',
    deviceId: PROVIDER_SCENARIO_IOS_SIMULATOR.id,
    platform: 'apple' as const,
    request: {
      command: 'gestureViewport',
      appBundleId: 'com.apple.Preferences',
      ...(includesKeyboard ? { includesKeyboard } : {}),
    },
    result: {
      x: IOS_SETTINGS_VIEWPORT.x,
      y: IOS_SETTINGS_VIEWPORT.y,
      x2: IOS_SETTINGS_VIEWPORT.width,
      y2: IOS_SETTINGS_VIEWPORT.height,
    },
  };
}

function bottomTabsContactSnapshotNodes(): RawSnapshotNode[] {
  return [
    {
      index: 0,
      type: 'Application',
      label: 'React Navigation Example',
      rect: { x: 0, y: 0, width: 402, height: 874 },
      enabled: true,
      hittable: true,
      depth: 0,
    },
    {
      index: 1,
      type: 'Window',
      rect: { x: 0, y: 0, width: 402, height: 874 },
      enabled: true,
      hittable: true,
      depth: 1,
      parentIndex: 0,
    },
    {
      index: 2,
      type: 'ScrollView',
      label: 'Contacts',
      rect: { x: 0, y: 116, width: 402, height: 675 },
      enabled: true,
      hittable: false,
      hiddenContentBelow: true,
      depth: 2,
      parentIndex: 1,
    },
    {
      index: 3,
      type: 'StaticText',
      label: 'Marissa Castillo',
      rect: { x: 52, y: 132, width: 110, height: 17 },
      enabled: true,
      hittable: false,
      depth: 3,
      parentIndex: 2,
    },
    {
      index: 4,
      type: 'StaticText',
      label: 'Emilee Moss',
      rect: { x: 52, y: 769, width: 86, height: 17 },
      enabled: true,
      hittable: false,
      depth: 3,
      parentIndex: 2,
    },
    {
      index: 5,
      type: 'Other',
      label: 'Article, unselected',
      rect: { x: 0, y: 791, width: 402, height: 83 },
      enabled: true,
      hittable: false,
      depth: 2,
      parentIndex: 1,
    },
    {
      index: 6,
      type: 'Button',
      label: 'Article, unselected',
      identifier: 'article',
      rect: { x: 0, y: 791, width: 101, height: 49 },
      enabled: true,
      hittable: false,
      depth: 3,
      parentIndex: 5,
    },
    {
      index: 7,
      type: 'Button',
      label: 'Chat, unselected',
      identifier: 'chat',
      rect: { x: 101, y: 791, width: 100, height: 49 },
      enabled: true,
      hittable: false,
      depth: 3,
      parentIndex: 5,
    },
    {
      index: 8,
      type: 'Button',
      label: 'Contacts, selected',
      identifier: 'contacts',
      selected: true,
      rect: { x: 201, y: 791, width: 101, height: 49 },
      enabled: true,
      hittable: false,
      depth: 3,
      parentIndex: 5,
    },
    {
      index: 9,
      type: 'Button',
      label: 'Albums, unselected',
      identifier: 'albums',
      rect: { x: 302, y: 791, width: 100, height: 49 },
      enabled: true,
      hittable: false,
      depth: 3,
      parentIndex: 5,
    },
  ];
}
