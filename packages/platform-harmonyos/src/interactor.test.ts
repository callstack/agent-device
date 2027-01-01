import { expect, test, vi } from 'vitest';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { createHarmonyHostStub } from './toolbox.fixtures.ts';

const { fillHarmony, openHarmonyApp, pressHarmonyKeyboardKey, snapshotHarmony, typeHarmony } =
  vi.hoisted(() => ({
    fillHarmony: vi.fn(async () => undefined),
    openHarmonyApp: vi.fn(async () => undefined),
    pressHarmonyKeyboardKey: vi.fn(async () => undefined),
    snapshotHarmony: vi.fn(async () => ({
      nodes: [{ index: 0, type: 'Button', label: 'Continue' }],
      truncated: false,
    })),
    typeHarmony: vi.fn(async () => undefined),
  }));

vi.mock('./app-lifecycle.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./app-lifecycle.ts')>()),
  openHarmonyApp,
}));

// The interactor imports the owning modules directly, so the test stubs them where they live.
vi.mock('./input-actions.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./input-actions.ts')>()),
  fillHarmony,
  pressHarmonyKeyboardKey,
  typeHarmony,
}));

vi.mock('./snapshot.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./snapshot.ts')>()),
  snapshotHarmony,
}));

import { createHarmonyInteractor } from './interactor.ts';

const device: DeviceInfo = {
  platform: 'harmonyos',
  id: 'emulator',
  name: 'emulator',
  kind: 'emulator',
  booted: true,
};

test('harmonyos snapshot stamps its channel and producer', async () => {
  const { toolbox } = createHarmonyHostStub();
  const result = await createHarmonyInteractor(toolbox, device).snapshot();

  if ('stage' in result) throw new Error('HarmonyOS snapshot must be presented');
  expect(result.backend).toBe('harmonyos-arkui');
  expect(result.producer).toBe('harmonyos-uitest');
  expect(result.nodes).toEqual([{ index: 0, type: 'Button', label: 'Continue' }]);
  expect(snapshotHarmony).toHaveBeenCalledWith(expect.objectContaining({}), device, undefined);
});

test('harmonyos keyboard dismiss invalidates gesture viewport through the Back route', async () => {
  const { toolbox } = createHarmonyHostStub();

  await expect(createHarmonyInteractor(toolbox, device).keyboardDismiss?.()).resolves.toEqual({
    kind: 'acknowledged',
  });

  expect(pressHarmonyKeyboardKey).toHaveBeenCalledWith(
    expect.objectContaining({ runShell: expect.any(Function) }),
    device,
    'Back',
  );
});

test('harmonyos open forwards launch args with the activity to the app launcher', async () => {
  const { toolbox } = createHarmonyHostStub();
  await createHarmonyInteractor(toolbox, device).open('com.example.application', {
    activity: 'EntryAbility',
    launchArgs: ['--ps', 'configKey', 'debug'],
  });

  expect(openHarmonyApp).toHaveBeenCalledWith(toolbox.hdc, device, 'com.example.application', {
    activity: 'EntryAbility',
    launchArgs: ['--ps', 'configKey', 'debug'],
  });
});

test('harmonyos type and fill forward the request signal to the input helpers', async () => {
  const { toolbox } = createHarmonyHostStub();
  const { signal } = new AbortController();
  const interactor = createHarmonyInteractor(toolbox, device, { signal });

  await interactor.type('hi', 25);
  await interactor.fill(10, 20, 'yo', 50);

  expect(typeHarmony).toHaveBeenCalledWith(toolbox.hdc, device, 'hi', 25, signal);
  expect(fillHarmony).toHaveBeenCalledWith(toolbox.hdc, device, 10, 20, 'yo', 50, signal);
});
