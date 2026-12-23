import { expect, test } from 'vitest';
import { INTERACTOR_OPERATIONS } from '@agent-device/contracts/interactor-operation-catalog';
import { runtimeSubjectFact } from '@agent-device/contracts/platform-runtime';
import type { DeviceBinding } from '@agent-device/contracts/platform-runtime';
import type {
  PlatformRuntimeHost,
  PlatformRuntimeOperations,
} from '@agent-device/contracts/platform-runtime-operations';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { createVegaPlatformRuntime } from './runtime.ts';

type LegacyLifecycleCell = Readonly<{
  openTarget: boolean;
  prepareAppleRunner: boolean;
  closeTarget: boolean;
  runtimeHints: boolean;
  portReverse: boolean;
}>;

/** Each operation's facts key paired with the name the TV-only refusal uses for it. */
const SERVED_ON_VEGA_TV = [
  { operation: 'captureSnapshot', label: 'snapshot' },
  { operation: 'typeText', label: 'type' },
  { operation: 'fillPoint', label: 'fill' },
  { operation: 'tapPoint', label: 'tap' },
  { operation: 'keyboardDismiss', label: 'keyboard dismiss' },
  { operation: 'back', label: 'back' },
  { operation: 'home', label: 'home' },
  { operation: 'tvRemote', label: 'tv-remote' },
] as const;

type VegaBinding = Awaited<ReturnType<ReturnType<typeof createVegaPlatformRuntime>['bind']>>;

function expectServedOnVegaTv(binding: VegaBinding, isVegaTv: boolean): void {
  for (const { operation, label } of SERVED_ON_VEGA_TV) {
    expect(binding.facts.operations[operation].available, operation).toBe(isVegaTv);
    expect(typeof binding.operations[operation], operation).toBe(
      isVegaTv ? 'function' : 'undefined',
    );
    expect(binding.facts.operations[operation], operation).toMatchObject(
      isVegaTv
        ? { available: true }
        : {
            available: false,
            reason: 'unsupported-device-kind',
            hint: `${label} currently supports only Vega TV devices.`,
          },
    );
  }
}

test.each([
  {
    name: 'Vega Virtual Device TV',
    device: {
      platform: 'vega' as const,
      id: 'vega-vvd',
      name: 'Vega VVD',
      kind: 'emulator' as const,
      target: 'tv' as const,
      booted: true,
    },
    // Legacy open/close descriptor bucket plus the Vega dispatch target gate.
    legacy: {
      openTarget: true,
      prepareAppleRunner: false,
      closeTarget: true,
      runtimeHints: false,
      portReverse: false,
    },
  },
  {
    name: 'physical Vega TV',
    device: {
      platform: 'vega' as const,
      id: '192.168.0.10:5555',
      name: 'Vega TV (SERIAL0000000001)',
      kind: 'device' as const,
      target: 'tv' as const,
      booted: true,
    },
    // A TV in developer mode is driven like the Virtual Device: the same SDK commands and toolkit.
    legacy: {
      openTarget: true,
      prepareAppleRunner: false,
      closeTarget: true,
      runtimeHints: false,
      portReverse: false,
    },
  },
  {
    name: 'Vega emulator mobile target',
    device: {
      platform: 'vega' as const,
      id: 'vega-mobile',
      name: 'Vega mobile',
      kind: 'emulator' as const,
      target: 'mobile' as const,
      booted: true,
    },
    legacy: {
      openTarget: false,
      prepareAppleRunner: false,
      closeTarget: false,
      runtimeHints: false,
      portReverse: false,
    },
  },
  {
    name: 'Vega emulator desktop target',
    device: {
      platform: 'vega' as const,
      id: 'vega-desktop',
      name: 'Vega desktop',
      kind: 'emulator' as const,
      target: 'desktop' as const,
      booted: true,
    },
    legacy: {
      openTarget: false,
      prepareAppleRunner: false,
      closeTarget: false,
      runtimeHints: false,
      portReverse: false,
    },
  },
  {
    name: 'synthetic Vega simulator TV',
    device: {
      platform: 'vega' as const,
      id: 'vega-simulator',
      name: 'Vega simulator',
      kind: 'simulator' as const,
      target: 'tv' as const,
      booted: true,
    },
    legacy: {
      openTarget: false,
      prepareAppleRunner: false,
      closeTarget: false,
      runtimeHints: false,
      portReverse: false,
    },
  },
] satisfies ReadonlyArray<
  Readonly<{ name: string; device: DeviceInfo; legacy: LegacyLifecycleCell }>
>)(
  'classifies the $name lifecycle denominator against the legacy dispatch cell',
  async ({ device, legacy }) => {
    const binding = await createVegaPlatformRuntime(lifecycleHost()).bind({
      device,
      intent: { kind: 'ordinary' },
      scope: {
        signal: new AbortController().signal,
        diagnostics: { emit: () => {} },
        progress: { report: () => {} },
      },
    });
    expect(binding.facts.operations.networkDump).toMatchObject({
      available: false,
      reason: 'unsupported-platform-leaf',
    });
    expect(binding.facts.operations.ensureReady).toMatchObject({ available: false });
    expect(binding.facts.operations.bootTarget).toMatchObject({ available: false });
    expect(binding.facts.operations.bootTargetHeadless).toMatchObject({ available: false });
    expect(binding.facts.operations.appState).toMatchObject({ available: false });
    expect(binding.facts.operations.listApps).toMatchObject({ available: false });
    const isVegaTv =
      device.target === 'tv' && (device.kind === 'emulator' || device.kind === 'device');
    expectServedOnVegaTv(binding, isVegaTv);
    expect(binding.facts.operations.captureSnapshotWithCustomActions).toMatchObject({
      available: false,
    });
    // Focus by point stays refused; text entry and fill are served on the virtual device and TV hardware.
    expect(binding.facts.operations.focusPoint).toMatchObject({
      available: false,
      reason: 'unsupported-platform-leaf',
      hint: 'focus is not supported on Vega OS: focus moves with the remote keys, not on request.',
    });
    expect(binding.facts.operations.longPressPoint).toMatchObject({
      available: false,
      reason: 'unsupported-platform-leaf',
    });
    expect(binding.operations.longPressPoint).toBeUndefined();
    expect(binding.operations.focusPoint).toBeUndefined();
    expect(binding.facts.operations.readTextAtPoint.available).toBe(false);
    expect(binding.operations.readTextAtPoint).toBeUndefined();
    expect(binding.facts.operations.setViewport).toMatchObject({ available: false });
    expect(binding.facts.operations.captureScreenshot).toMatchObject({
      available: false,
      hint: 'screenshot is not supported on Vega OS: it exposes an element tree, not an image.',
    });
    expect(binding.operations.captureScreenshot).toBeUndefined();
    expect(binding.operations.setViewport).toBeUndefined();
    // The runtime names the families it binds, so its facts must admit no operation outside them.
    for (const { operation } of INTERACTOR_OPERATIONS) {
      expect(typeof binding.operations[operation], operation).toBe(
        binding.facts.operations[operation].available ? 'function' : 'undefined',
      );
    }
    if (isVegaTv) {
      expect(runtimeSubjectFact(binding.facts.operations.tvRemote, 'select')).toEqual({
        available: true,
      });
      for (const button of ['volume-up', 'android-keycode:300']) {
        expect(runtimeSubjectFact(binding.facts.operations.tvRemote, button)).toMatchObject({
          available: false,
          reason: 'unsupported-platform-leaf',
        });
      }
    }
    expect(binding.facts.operations.setOrientation).toMatchObject({
      available: false,
      reason: 'unsupported-platform-leaf',
      hint: 'orientation is not supported on Vega OS.',
    });
    expect(binding.operations.setOrientation).toBeUndefined();
    expect(binding.facts.operations.unlockOrientation).toMatchObject({
      available: false,
      reason: 'unsupported-platform-leaf',
      hint: 'orientation is not supported on Vega OS.',
    });
    expect(binding.operations.unlockOrientation).toBeUndefined();
    for (const operation of ['keyboardStatus', 'keyboardEnter'] as const) {
      expect(binding.facts.operations[operation]).toMatchObject({
        available: false,
        reason: 'unsupported-platform-leaf',
        hint: 'keyboard is not supported on Vega OS.',
      });
      expect(binding.operations[operation]).toBeUndefined();
    }
    // R55/R56: Vega never carried a `clipboard` or `app-switcher` bucket either.
    for (const operation of ['readClipboard', 'writeClipboard'] as const) {
      expect(binding.facts.operations[operation]).toMatchObject({
        available: false,
        reason: 'unsupported-platform-leaf',
        hint: 'clipboard is not supported on Vega OS.',
      });
      expect(binding.operations[operation]).toBeUndefined();
    }
    for (const button of ['appSwitcher', 'actionButton'] as const) {
      expect(binding.facts.operations[button]).toMatchObject({
        available: false,
        reason: 'unsupported-platform-leaf',
        hint: 'System buttons other than home are not supported on Vega OS.',
      });
      expect(binding.operations[button]).toBeUndefined();
    }
    expect(binding.facts.operations.sendTelephonyEvent).toMatchObject({
      available: false,
      reason: 'unsupported-platform-leaf',
      hint: 'telephony is not supported on Vega OS.',
    });
    expect(binding.operations.sendTelephonyEvent).toBeUndefined();
    expect(binding.facts.operations.triggerAppEvent).toMatchObject({
      available: false,
      reason: 'unsupported-platform-leaf',
      hint: 'trigger-app-event is not supported on Vega OS.',
    });
    expect(binding.operations.triggerAppEvent).toBeUndefined();
    expect(binding.facts.operations.setSetting).toMatchObject({
      available: false,
      reason: 'unsupported-platform-leaf',
      hint: 'settings is not supported on Vega OS.',
    });
    expect(binding.operations.setSetting).toBeUndefined();
    for (const operation of ['readAlert', 'awaitAlert', 'acceptAlert', 'dismissAlert'] as const) {
      expect(binding.facts.operations[operation]).toMatchObject({
        available: false,
        reason: 'unsupported-platform-leaf',
        hint: 'alert is not supported on Vega OS.',
      });
      expect(binding.operations[operation]).toBeUndefined();
    }
    expectLifecycleFacts(binding, legacy);
  },
);

function lifecycleHost(): PlatformRuntimeHost {
  return {
    localInteractors: { resolve: async () => ({}) },
  } as unknown as PlatformRuntimeHost;
}

function expectLifecycleFacts(
  binding: DeviceBinding<PlatformRuntimeOperations>,
  legacy: LegacyLifecycleCell,
): void {
  const operations = [
    ['openTarget', ['resolveOpenTarget', 'prepareApplicationOpen', 'openApplication']],
    ['prepareAppleRunner', ['prepareAppleRunner']],
    ['closeTarget', ['closeApplication', 'finalizeApplicationClose']],
    ['runtimeHints', ['applyRuntimeHints', 'clearRuntimeHints']],
    ['portReverse', ['configureProviderPortReverse']],
  ] as const;
  for (const [facet, names] of operations) {
    for (const name of names) {
      expect(binding.facts.operations[name].available).toBe(legacy[facet]);
      if (legacy[facet]) expect(binding.operations[name]).toBeTypeOf('function');
      else expect(binding.operations[name]).toBeUndefined();
    }
  }
}

// R52/R53: `gesture`, `scroll` and `swipe` never carried a vega capability bucket, so no cell of
// the gesture family was ever admitted on this owner.
test('declares every Vega gesture and scroll cell unavailable', async () => {
  const facts = await createVegaPlatformRuntime(lifecycleHost()).inspectFacts({
    platform: 'vega',
    id: 'vega-vvd',
    name: 'Vega VVD',
    kind: 'emulator',
    target: 'tv',
    booted: true,
  });
  for (const operation of [
    'performGesturePlan',
    'performDirectionalFlingPlan',
    'gestureViewport',
  ] as const) {
    expect(facts.operations[operation]).toMatchObject({
      available: false,
      hint: 'Gestures are not supported on Vega OS: a point is tapped, never dragged.',
    });
  }
  // Two tiers keep the retired closures' own wording instead of this owner's: two-contact
  // synthesis refused with no hint at all on a non-Android, non-Apple platform, and
  // target-authored drag refused by naming the phases an adapter must preserve.
  expect(facts.operations.performMultiTouchGesturePlan).toEqual({
    available: false,
    reason: 'unsupported-platform-leaf',
  });
  expect(facts.operations.performTargetAuthoredDrag).toMatchObject({
    available: false,
    hint: expect.stringContaining('source hold, timed movement, and destination hold'),
  });
  expect(facts.operations.scrollDirection).toMatchObject({
    available: false,
    hint: 'scroll is not supported on Vega OS: a page moves with the remote keys, not with a scroll.',
  });
});
