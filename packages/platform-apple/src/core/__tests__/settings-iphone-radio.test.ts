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
