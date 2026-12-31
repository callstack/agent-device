import { beforeEach, expect, test, vi } from 'vitest';
import type { RunnerCommand } from '@agent-device/apple-runner';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { setIphoneRadio } from '../settings-iphone-radio.ts';
import { runAppleRunnerCommand } from '../runner-client.ts';
import { launchCoreDeviceApp, requireWiredIosConnection } from '../physical-device-coredevice.ts';

vi.mock('../runner-client.ts', () => ({ runAppleRunnerCommand: vi.fn() }));
vi.mock('../physical-device-coredevice.ts', () => ({
  launchCoreDeviceApp: vi.fn(),
  requireWiredIosConnection: vi.fn(),
}));

const phone: DeviceInfo = {
  id: 'phone',
  name: 'iPhone',
  kind: 'device',
  platform: 'apple',
  appleOs: 'ios',
};
const app = 'com.example.test';
const preferences = 'com.apple.Preferences';
const wifiPageUrl = 'prefs:root=WIFI';

const rects = {
  airplaneSwitch: { x: 20, y: 333, width: 374, height: 52.5 },
  wifiRow: { x: 20, y: 385, width: 374, height: 52.5 },
  wifiSwitch: { x: 20, y: 300, width: 374, height: 52.5 },
  backButton: { x: 10, y: 40, width: 40, height: 40 },
};
const centers = {
  airplaneSwitch: { x: 368, y: 359 },
  wifiRow: { x: 207, y: 411 },
  wifiSwitch: { x: 368, y: 326 },
  backButton: { x: 30, y: 60 },
};

function switchNode(
  identifier: string,
  rect: { x: number; y: number; width: number; height: number },
  value: string,
) {
  return {
    index: 0,
    type: 'Switch',
    identifier,
    label: 'Localized label',
    rect,
    value,
  };
}

function rootNodes(state: { airplane: boolean; unreadable?: boolean }) {
  return [
    switchNode(
      'com.apple.settings.airplaneMode',
      rects.airplaneSwitch,
      state.unreadable ? 'unknown' : String(Number(state.airplane)),
    ),
    {
      index: 1,
      type: 'Button',
      identifier: 'com.apple.settings.wifi',
      label: 'Localized Wi-Fi row',
      rect: rects.wifiRow,
      hittable: true,
    },
  ];
}

function wifiNodes(state: { wifi: boolean; unreadable?: boolean }) {
  return [
    switchNode(
      'wifiSettings.powerToggle',
      rects.wifiSwitch,
      state.unreadable ? 'unknown' : String(Number(state.wifi)),
    ),
    {
      index: 1,
      type: 'Button',
      identifier: 'BackButton',
      rect: rects.backButton,
      hittable: true,
    },
  ];
}

function scriptedSettings(handlers: {
  snapshot: (call: number) => Record<string, unknown>[];
  onTap?: (point: { x: number; y: number }) => void;
  onBack?: () => void;
}) {
  let snapshots = 0;
  const actions: string[] = [];
  vi.mocked(launchCoreDeviceApp).mockImplementation(async (_device, bundle) => {
    actions.push(`activate ${bundle}`);
  });
  vi.mocked(runAppleRunnerCommand).mockImplementation(async (_device, command: RunnerCommand) => {
    if (command.command === 'appState') return { applicationState: 'runningForeground' };
    if (command.command === 'snapshot') {
      snapshots += 1;
      return { nodes: handlers.snapshot(snapshots) };
    }
    if (command.command === 'tap') {
      const point = { x: command.x ?? -1, y: command.y ?? -1 };
      actions.push(`tap ${point.x},${point.y}`);
      handlers.onTap?.(point);
      return {};
    }
    if (command.command === 'backInApp') {
      actions.push('backInApp');
      handlers.onBack?.();
      return {};
    }
    throw Error('Unexpected command ' + command.command);
  });
  return { actions };
}

function settingsScreen(initial: {
  wifi: boolean;
  airplane: boolean;
  startPage?: 'root' | 'wifi';
  unreadable?: boolean;
  stayOn?: boolean;
  honorsPayload?: boolean;
  appForeground?: boolean;
}) {
  const radio = { wifi: initial.wifi, airplane: initial.airplane };
  let page: 'root' | 'wifi' = initial.startPage ?? 'root';
  const actions: string[] = [];
  vi.mocked(launchCoreDeviceApp).mockImplementation(
    async (_device, bundle, options?: { payloadUrl?: string }) => {
      actions.push(`activate ${bundle}${options?.payloadUrl ? ` ${options.payloadUrl}` : ''}`);
      if (bundle !== preferences) return;
      if (options?.payloadUrl === wifiPageUrl && initial.honorsPayload !== false) page = 'wifi';
      else if (options?.payloadUrl === undefined) page = 'root';
    },
  );
  const applyTap = (point: { x: number; y: number }) => {
    actions.push(`tap ${point.x},${point.y}`);
    if (point.y === centers.airplaneSwitch.y && !initial.stayOn) {
      radio.airplane = !radio.airplane;
    } else if (point.y === centers.wifiRow.y) {
      page = 'wifi';
    } else if (point.y === centers.wifiSwitch.y && page === 'wifi' && !initial.stayOn) {
      radio.wifi = !radio.wifi;
    } else if (point.y === centers.backButton.y) {
      page = 'root';
    }
  };
  vi.mocked(runAppleRunnerCommand).mockImplementation(async (_device, command: RunnerCommand) => {
    if (command.command === 'appState') {
      return {
        applicationState: initial.appForeground === false ? 'background' : 'runningForeground',
      };
    }
    if (command.command === 'tap') {
      if (command.x === undefined || command.y === undefined) throw Error('tap needs a point');
      applyTap({ x: command.x, y: command.y });
      return {};
    }
    if (command.command === 'backInApp') {
      actions.push('backInApp');
      page = 'root';
      return {};
    }
    if (command.command === 'snapshot') {
      return {
        nodes:
          page === 'wifi'
            ? wifiNodes({ ...radio, unreadable: initial.unreadable })
            : rootNodes({ ...radio, unreadable: initial.unreadable }),
      };
    }
    throw Error('Unexpected command ' + command.command);
  });
  return { actions, radio };
}

beforeEach(() => vi.resetAllMocks());

test('turns real Wi-Fi off and back on by identifier and restores the session app', async () => {
  const { radio, actions } = settingsScreen({ wifi: true, airplane: false });
  expect(await setIphoneRadio(phone, 'wifi', false, app, {})).toEqual({
    wifi: 'disabled',
    previousState: 'enabled',
  });
  expect(radio.wifi).toBe(false);
  expect(await setIphoneRadio(phone, 'wifi', true, app, {})).toEqual({
    wifi: 'enabled',
    previousState: 'disabled',
  });
  expect(radio.wifi).toBe(true);
  expect(actions).toEqual([
    `activate ${preferences} ${wifiPageUrl}`,
    `tap ${centers.wifiSwitch.x},${centers.wifiSwitch.y}`,
    `activate ${app}`,
    `activate ${preferences} ${wifiPageUrl}`,
    `tap ${centers.wifiSwitch.x},${centers.wifiSwitch.y}`,
    `activate ${app}`,
  ]);
});

test('turns Airplane Mode on and off by identifier', async () => {
  const { radio } = settingsScreen({ wifi: true, airplane: false });
  expect(await setIphoneRadio(phone, 'airplane', true, app, {})).toEqual({
    airplaneMode: 'enabled',
    previousState: 'disabled',
  });
  expect(radio.airplane).toBe(true);
  expect(await setIphoneRadio(phone, 'airplane', false, app, {})).toEqual({
    airplaneMode: 'disabled',
    previousState: 'enabled',
  });
  expect(radio.airplane).toBe(false);
});

test('falls back to the identified Wi-Fi row when the Settings deep link is ignored', async () => {
  const { radio, actions } = settingsScreen({
    wifi: true,
    airplane: false,
    honorsPayload: false,
  });
  expect(await setIphoneRadio(phone, 'wifi', false, app, {})).toEqual({
    wifi: 'disabled',
    previousState: 'enabled',
  });
  expect(radio.wifi).toBe(false);
  expect(actions.filter((action) => action.startsWith('tap '))).toEqual([
    `tap ${centers.wifiRow.x},${centers.wifiRow.y}`,
    `tap ${centers.wifiSwitch.x},${centers.wifiSwitch.y}`,
  ]);
});

test('walks back from a Settings sub-page to reach Airplane Mode', async () => {
  const { radio } = settingsScreen({ wifi: true, airplane: false, startPage: 'wifi' });
  expect(await setIphoneRadio(phone, 'airplane', true, app, {})).toEqual({
    airplaneMode: 'enabled',
    previousState: 'disabled',
  });
  expect(radio.airplane).toBe(true);
});

test('does not open Settings when the wired connection cannot be established', async () => {
  vi.mocked(requireWiredIosConnection).mockRejectedValue(new Error('unwired'));
  await expect(setIphoneRadio(phone, 'wifi', false, app, {})).rejects.toThrow('unwired');
  expect(runAppleRunnerCommand).not.toHaveBeenCalled();
});

test('refuses an unreadable switch before tapping and returns to the session app', async () => {
  const { actions } = settingsScreen({ wifi: true, airplane: false, unreadable: true });
  await expect(setIphoneRadio(phone, 'airplane', true, app, {})).rejects.toMatchObject({
    details: { reason: 'ios-radio-switch-unreadable' },
  });
  expect(actions).toEqual([`activate ${preferences}`, `activate ${app}`]);
});

test('a tap that leaves the radio unchanged cannot report success', async () => {
  vi.useFakeTimers();
  try {
    const { actions } = settingsScreen({
      wifi: true,
      airplane: false,
      stayOn: true,
    });
    const check = expect(setIphoneRadio(phone, 'airplane', true, app, {})).rejects.toMatchObject({
      details: {
        reason: 'ios-radio-not-confirmed',
        previousState: 'disabled',
        requested: 'enabled',
        airplaneMode: 'disabled',
      },
    });
    await vi.advanceTimersByTimeAsync(6500);
    await check;
    expect(actions).toContain(`tap ${centers.airplaneSwitch.x},${centers.airplaneSwitch.y}`);
  } finally {
    vi.useRealTimers();
  }
});

test('waits for dynamic top banners to settle before tapping Airplane Mode', async () => {
  const shiftedRect = { x: 16, y: 679, width: 343, height: 44 };
  const shiftedCenter = { x: 337, y: 701 };
  let airplane = false;
  const { actions } = scriptedSettings({
    snapshot: (call) => {
      if (call === 1) return [{ index: 0, type: 'Application', label: 'Settings' }];
      const rect = call === 2 ? rects.airplaneSwitch : shiftedRect;
      return [switchNode('com.apple.settings.airplaneMode', rect, String(Number(airplane)))];
    },
    onTap: (point) => {
      if (point.x === shiftedCenter.x && point.y === shiftedCenter.y) airplane = true;
    },
  });

  expect(await setIphoneRadio(phone, 'airplane', true, app, {})).toEqual({
    airplaneMode: 'enabled',
    previousState: 'disabled',
  });
  expect(actions.filter((action) => action.startsWith('tap '))).toEqual([
    `tap ${shiftedCenter.x},${shiftedCenter.y}`,
  ]);
});

test('does not tap a stale Wi-Fi root row while the prefs:root=WIFI push is mid-transition', async () => {
  let wifi = true;
  const { actions } = scriptedSettings({
    snapshot: (call) => (call === 1 ? rootNodes({ airplane: false }) : wifiNodes({ wifi })),
    onTap: (point) => {
      if (point.x === centers.wifiSwitch.x && point.y === centers.wifiSwitch.y) wifi = false;
    },
  });

  expect(await setIphoneRadio(phone, 'wifi', false, app, {})).toEqual({
    wifi: 'disabled',
    previousState: 'enabled',
  });
  expect(actions.filter((action) => action.startsWith('tap '))).toEqual([
    `tap ${centers.wifiSwitch.x},${centers.wifiSwitch.y}`,
  ]);
});

test('walks back from an iOS 18 sub-page via backInApp', async () => {
  let onRoot = false;
  let airplane = false;
  const { actions } = scriptedSettings({
    snapshot: () =>
      onRoot
        ? rootNodes({ airplane })
        : [
            {
              index: 9,
              type: 'NavigationBar',
              identifier: 'Wi-Fi',
              label: '設定',
              hittable: true,
              rect: { x: 0, y: 44, width: 375, height: 44 },
            },
            {
              index: 10,
              parentIndex: 9,
              type: 'Button',
              label: '設定',
              hittable: true,
              rect: { x: 0, y: 44, width: 93, height: 44 },
            },
          ],
    onBack: () => {
      onRoot = true;
    },
    onTap: (point) => {
      if (point.x === centers.airplaneSwitch.x && point.y === centers.airplaneSwitch.y) {
        airplane = true;
      }
    },
  });

  expect(await setIphoneRadio(phone, 'airplane', true, app, {})).toEqual({
    airplaneMode: 'enabled',
    previousState: 'disabled',
  });
  expect(actions).toContain('backInApp');
  expect(actions.filter((action) => action.startsWith('tap '))).toEqual([
    `tap ${centers.airplaneSwitch.x},${centers.airplaneSwitch.y}`,
  ]);
});

test('toggles an iOS 18 unidentified Wi-Fi switch when its label prefixes the tapped Wi-Fi row', async () => {
  const ios18WifiSwitchRect = { x: 292, y: 344, width: 51, height: 31 };
  const ios18WifiSwitchCenter = { x: 328, y: 360 };
  let page: 'wifi' | 'root' = 'wifi';
  let wifi = true;
  const { actions } = scriptedSettings({
    snapshot: () =>
      page === 'root'
        ? [
            switchNode('com.apple.settings.airplaneMode', rects.airplaneSwitch, '0'),
            {
              index: 1,
              type: 'Button',
              identifier: 'com.apple.settings.wifi',
              label: 'Wi‑Fi, HomeNet',
              rect: rects.wifiRow,
              hittable: true,
            },
          ]
        : [
            {
              index: 9,
              type: 'NavigationBar',
              label: 'Settings',
              hittable: true,
              rect: { x: 0, y: 44, width: 375, height: 44 },
            },
            {
              index: 10,
              parentIndex: 9,
              type: 'Button',
              label: 'Settings',
              hittable: true,
              rect: { x: 0, y: 44, width: 93, height: 44 },
            },
            {
              index: 33,
              type: 'Switch',
              label: 'Wi‑Fi',
              value: String(Number(wifi)),
              hittable: true,
              rect: ios18WifiSwitchRect,
            },
          ],
    onBack: () => {
      page = 'root';
    },
    onTap: (point) => {
      if (point.x === centers.wifiRow.x && point.y === centers.wifiRow.y) page = 'wifi';
      else if (point.x === ios18WifiSwitchCenter.x && point.y === ios18WifiSwitchCenter.y) {
        wifi = false;
      }
    },
  });

  expect(await setIphoneRadio(phone, 'wifi', false, app, {})).toEqual({
    wifi: 'disabled',
    previousState: 'enabled',
  });
  expect(actions).toContain('backInApp');
  expect(actions.filter((action) => action.startsWith('tap '))).toEqual([
    `tap ${centers.wifiRow.x},${centers.wifiRow.y}`,
    `tap ${ios18WifiSwitchCenter.x},${ios18WifiSwitchCenter.y}`,
  ]);
});

test('refuses an unidentified switch after tapping the Wi-Fi row if its label does not match', async () => {
  vi.useFakeTimers();
  try {
    let page: 'root' | 'bluetooth' = 'root';
    const { actions } = scriptedSettings({
      snapshot: () =>
        page === 'root'
          ? [
              switchNode('com.apple.settings.airplaneMode', rects.airplaneSwitch, '0'),
              {
                index: 1,
                type: 'Button',
                identifier: 'com.apple.settings.wifi',
                label: 'Wi‑Fi, Off',
                rect: rects.wifiRow,
                hittable: true,
              },
            ]
          : [
              {
                index: 33,
                type: 'Switch',
                label: 'Bluetooth',
                value: '1',
                hittable: true,
                rect: { x: 292, y: 344, width: 51, height: 31 },
              },
            ],
      onTap: (point) => {
        if (point.x === centers.wifiRow.x && point.y === centers.wifiRow.y) page = 'bluetooth';
      },
    });

    const check = expect(setIphoneRadio(phone, 'wifi', false, app, {})).rejects.toMatchObject({
      details: { reason: 'ios-radio-switch-unreadable' },
    });
    await vi.advanceTimersByTimeAsync(5000);
    await check;
    expect(actions.filter((action) => action.startsWith('tap '))).toEqual([
      `tap ${centers.wifiRow.x},${centers.wifiRow.y}`,
    ]);
  } finally {
    vi.useRealTimers();
  }
});

test('refuses an unidentified switch when Settings never navigated through the identified Wi-Fi row', async () => {
  vi.useFakeTimers();
  try {
    const { actions } = scriptedSettings({
      snapshot: () => [
        {
          index: 33,
          type: 'Switch',
          label: 'Bluetooth',
          value: '1',
          hittable: true,
          rect: { x: 292, y: 344, width: 51, height: 31 },
        },
      ],
    });

    const check = expect(setIphoneRadio(phone, 'wifi', false, app, {})).rejects.toMatchObject({
      details: { reason: 'ios-radio-switch-unreadable' },
    });
    await vi.advanceTimersByTimeAsync(5000);
    await check;
    expect(actions.filter((action) => action.startsWith('tap '))).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

test('refuses to tap when the target switch keeps shifting across every settle sample', async () => {
  vi.useFakeTimers();
  try {
    const { actions } = scriptedSettings({
      snapshot: (call) => [
        switchNode(
          'com.apple.settings.airplaneMode',
          { x: 16, y: 300 + call * 20, width: 343, height: 44 },
          '0',
        ),
      ],
    });

    const check = expect(setIphoneRadio(phone, 'airplane', true, app, {})).rejects.toMatchObject({
      details: { reason: 'ios-radio-switch-unreadable' },
    });
    await vi.advanceTimersByTimeAsync(5000);
    await check;
    expect(actions.filter((action) => action.startsWith('tap '))).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

test('does not repeat a Wi-Fi row tap while Settings still reports the pre-transition root screen', async () => {
  let lastSnapshotCall = 0;
  let tappedWifiRowAt = 0;
  let wifi = true;
  const { actions } = scriptedSettings({
    snapshot: (call) => {
      lastSnapshotCall = call;
      if (tappedWifiRowAt > 0 && call > tappedWifiRowAt + 2) {
        return wifiNodes({ wifi });
      }
      return rootNodes({ airplane: false });
    },
    onTap: (point) => {
      if (point.x === centers.wifiRow.x && point.y === centers.wifiRow.y) {
        tappedWifiRowAt = lastSnapshotCall;
      } else if (point.x === centers.wifiSwitch.x && point.y === centers.wifiSwitch.y) {
        wifi = false;
      }
    },
  });

  expect(await setIphoneRadio(phone, 'wifi', false, app, {})).toEqual({
    wifi: 'disabled',
    previousState: 'enabled',
  });
  expect(actions.filter((action) => action.startsWith('tap '))).toEqual([
    `tap ${centers.wifiRow.x},${centers.wifiRow.y}`,
    `tap ${centers.wifiSwitch.x},${centers.wifiSwitch.y}`,
  ]);
});
