import { vi } from 'vitest';
import type { TypeTextBackendResult } from '@agent-device/contracts/interactor-types';
import type {
  ElementTextReadOutcome,
  ReadTextAtPointInput,
} from '@agent-device/contracts/element-text-runtime';
import type { FocusPointInput } from '@agent-device/contracts/focus-runtime';
import {
  type DeviceBinding,
  type RuntimeFacts,
  localRuntimeOwner,
  narrowDeviceBinding,
} from '@agent-device/contracts/platform-runtime';
import type { PlatformRuntimeOperations } from '@agent-device/contracts/platform-runtime-operations';
import type { CaptureSnapshotInput } from '@agent-device/contracts/snapshot-runtime';
import type { TypeTextInput } from '@agent-device/contracts/type-text-runtime';
import {
  type FillPointInput,
  type FillRefInput,
  type HoverPointInput,
  type HoverRefInput,
  type LongPressPointInput,
  type TapElementSelectorInput,
  type TapPointInput,
  type TapRefInput,
  type TouchRuntimeOperations,
  HOVER_UNAVAILABLE_HINT,
} from '@agent-device/contracts/touch-runtime';
import type {
  QuerySelectorInput,
  QuerySelectorResult,
} from '@agent-device/contracts/selector-observation-runtime';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { DaemonPlatformServices } from '../../core/platform-services.ts';
import type {
  BindDeviceRuntime,
  InspectDeviceRuntimeFacts,
} from '../../core/request-runtime-binding.ts';
import { captureSnapshotWithInteractor } from '../../core/snapshot-interactor-capture.ts';
import { daemonPlatformServicesFixture } from '../../__tests__/support/platform-services-fixture.ts';
import { androidObservationFixture } from '../../__tests__/support/android-observation-fixture.ts';
import { createUnavailableRuntimeFactsForTest } from '@agent-device/test-kit';

/**
 * The request-bound runtime seam `get` consumes, faked at `inspectFacts` / `bindDevice` — never
 * at `-device/device-selection/dispatch-resolve`. The bound capture still runs the interactor capture the surrounding
 * interaction tests already mock, so only the two `get` operations are fixture-owned here.
 */
export const mockReadTextAtPoint = vi.fn(
  async (_input: ReadTextAtPointInput): Promise<ElementTextReadOutcome> =>
    Object.freeze({ status: 'unreadable', reason: 'no-text-at-point' } as const),
);

/**
 * `find <q> focus` shares the `focus` unit's bound operation (R40), so this fixture owns it too:
 * mutating find binds the same runtime the generic `focus` leaf does.
 */
export const mockFocusPoint = vi.fn(async (_input: FocusPointInput): Promise<void> => undefined);

/**
 * `type` and `find <q> type` share the `type` unit's bound operation (R41), exactly as focus
 * does: mutating handlers bind the same runtime the interaction route admits.
 */
export const mockTypeText = vi.fn(
  async (_input: TypeTextInput): Promise<TypeTextBackendResult | void> => undefined,
);
export const mockTapPoint = vi.fn(
  async (input: TapPointInput): Promise<Record<string, unknown> | void> => ({
    x: input.point.x,
    y: input.point.y,
  }),
);
const mockTapRef = vi.fn(async (input: TapRefInput) => ({
  ref: input.ref.replace(/^@/, ''),
}));
export const mockLongPressPoint = vi.fn(async (input: LongPressPointInput) => ({
  x: input.point.x,
  y: input.point.y,
  durationMs: input.durationMs,
}));
export const mockHoverPoint = vi.fn(async (input: HoverPointInput) => ({
  x: input.point.x,
  y: input.point.y,
}));
export const mockHoverRef = vi.fn(async (input: HoverRefInput) => ({
  ref: input.ref.replace(/^@/, ''),
}));
export const mockFillPoint = vi.fn(
  async (input: FillPointInput): Promise<Record<string, unknown> | void> => ({
    x: input.point.x,
    y: input.point.y,
  }),
);
const mockFillRef = vi.fn(async (input: FillRefInput) => ({
  ref: input.ref.replace(/^@/, ''),
  text: input.text,
  delayMs: input.delayMs,
}));
export const mockTapElementSelector = vi.fn(async (_input: TapElementSelectorInput) => ({}));

/**
 * The CONDITIONAL live selector read (#1542 rescue). Off by default so only the tests that pin
 * the rescue's wiring flip it; when advertised, the binding answers through this mock.
 */
export const mockQuerySelector = vi.fn(
  async (_input: QuerySelectorInput): Promise<QuerySelectorResult> => ({ found: false }),
);

/**
 * The CONDITIONAL pre-dispatch hit test (ADR 0039). Off by default so only the tests that pin its
 * wiring flip it; when advertised, the binding answers through this mock.
 */
export const mockReadTouchReceiver = vi.fn<TouchRuntimeOperations['readTouchReceiver']>(
  async () => ({ kind: 'target' }),
);

/**
 * Flip to model an exact owner cell: no live element read (web, HarmonyOS, provider), no capture
 * at all (the watchOS sentinel, an inactive provider), which refuses admission outright, or no
 * touch (a device kind whose family cannot drive a point focus).
 */
export const elementReadFixtureState = {
  readTextAtPointAvailable: true,
  captureSnapshotAvailable: true,
  focusPointAvailable: true,
  typeTextAvailable: true,
  tapElementSelectorAvailable: true,
  /** Off by default: only the tests pinning the #1542 rescue wiring advertise the live read. */
  querySelectorAvailable: false,
  /** Off by default: only the tests pinning the touch receiver wiring advertise the hit test. */
  readTouchReceiverAvailable: false,
};

export function resetGetRuntimeFixture(): void {
  mockReadTextAtPoint.mockReset();
  mockReadTextAtPoint.mockResolvedValue(
    Object.freeze({ status: 'unreadable', reason: 'no-text-at-point' } as const),
  );
  mockFocusPoint.mockReset();
  mockFocusPoint.mockResolvedValue(undefined);
  mockTypeText.mockReset();
  mockTypeText.mockResolvedValue(undefined);
  mockTapPoint.mockReset();
  mockTapPoint.mockImplementation(async (input) => ({ x: input.point.x, y: input.point.y }));
  mockTapRef.mockReset();
  mockTapRef.mockImplementation(async (input) => ({ ref: input.ref.replace(/^@/, '') }));
  mockLongPressPoint.mockReset();
  mockLongPressPoint.mockImplementation(async (input) => ({
    x: input.point.x,
    y: input.point.y,
    durationMs: input.durationMs,
  }));
  mockHoverPoint.mockReset();
  mockHoverPoint.mockImplementation(async (input) => ({ x: input.point.x, y: input.point.y }));
  mockHoverRef.mockReset();
  mockHoverRef.mockImplementation(async (input) => ({ ref: input.ref.replace(/^@/, '') }));
  mockFillPoint.mockReset();
  mockFillPoint.mockImplementation(async (input) => ({ x: input.point.x, y: input.point.y }));
  mockFillRef.mockReset();
  mockFillRef.mockImplementation(async (input) => ({
    ref: input.ref.replace(/^@/, ''),
    text: input.text,
    delayMs: input.delayMs,
  }));
  mockTapElementSelector.mockReset();
  mockTapElementSelector.mockResolvedValue({});
  (mockInspectElementReadFacts as unknown as ReturnType<typeof vi.fn>).mockClear();
  (mockBindElementReadRuntime as unknown as ReturnType<typeof vi.fn>).mockClear();
  elementReadFixtureState.readTextAtPointAvailable = true;
  elementReadFixtureState.captureSnapshotAvailable = true;
  elementReadFixtureState.focusPointAvailable = true;
  elementReadFixtureState.typeTextAvailable = true;
  elementReadFixtureState.tapElementSelectorAvailable = true;
  elementReadFixtureState.querySelectorAvailable = false;
  elementReadFixtureState.readTouchReceiverAvailable = false;
  mockQuerySelector.mockReset();
  mockQuerySelector.mockResolvedValue({ found: false });
  mockReadTouchReceiver.mockReset();
  mockReadTouchReceiver.mockResolvedValue({ kind: 'target' });
}

const available = Object.freeze({ available: true } as const);
const unavailable = Object.freeze({
  available: false,
  reason: 'owner-capability-missing',
} as const);

function elementReadFacts(device: DeviceInfo): RuntimeFacts<PlatformRuntimeOperations> {
  const base = createUnavailableRuntimeFactsForTest(device, localRuntimeOwner('apple'));
  return Object.freeze({
    device: base.device,
    operations: {
      ...base.operations,
      captureSnapshot: elementReadFixtureState.captureSnapshotAvailable ? available : unavailable,
      // The selector plan requires this row too on a session with no tracked app.
      captureSnapshotWithoutActiveApp: elementReadFixtureState.captureSnapshotAvailable
        ? available
        : unavailable,
      readTextAtPoint: elementReadFixtureState.readTextAtPointAvailable ? available : unavailable,
      focusPoint: elementReadFixtureState.focusPointAvailable ? available : unavailable,
      typeText: elementReadFixtureState.typeTextAvailable ? available : unavailable,
      ...fixtureTouchFacts(device),
    },
  });
}

function fixtureTouchFacts(device: DeviceInfo) {
  const ref = device.platform === 'web' ? available : unavailable;
  return {
    tapPoint: available,
    tapRef: ref,
    longPressPoint: available,
    hoverPoint:
      device.platform === 'web'
        ? available
        : Object.freeze({ ...unavailable, hint: HOVER_UNAVAILABLE_HINT }),
    hoverRef: ref,
    fillPoint: available,
    fillRef: ref,
    tapElementSelector: elementReadFixtureState.tapElementSelectorAvailable
      ? available
      : unavailable,
    querySelector: elementReadFixtureState.querySelectorAvailable ? available : unavailable,
    readTouchReceiver: elementReadFixtureState.readTouchReceiverAvailable ? available : unavailable,
  };
}

const mockInspectElementReadFacts: InspectDeviceRuntimeFacts = vi.fn(async (device: DeviceInfo) =>
  elementReadFacts(device),
);

const mockBindElementReadRuntime: BindDeviceRuntime = vi.fn(async (device: DeviceInfo, use) => {
  const facts = elementReadFacts(device);
  // Delegates to the interactor capture the surrounding suites already mock, so only the two
  // selector operations are fixture-owned here.
  const capture = async (input: CaptureSnapshotInput) =>
    await captureSnapshotWithInteractor({
      device,
      runnerContext: { ...input.execution, appBundleId: input.options?.appBundleId },
      options: { ...input.options },
    });
  const binding: DeviceBinding<PlatformRuntimeOperations> = Object.freeze({
    device,
    owner: localRuntimeOwner('apple'),
    facts,
    operations: Object.freeze({
      captureSnapshot: capture,
      // The selector plan takes this row on a session with no tracked app, so an owner that
      // advertises it must implement it or `narrowDeviceBinding` rejects the contract.
      captureSnapshotWithoutActiveApp: capture,
      ...(elementReadFixtureState.readTextAtPointAvailable
        ? { readTextAtPoint: mockReadTextAtPoint }
        : {}),
      ...(elementReadFixtureState.focusPointAvailable ? { focusPoint: mockFocusPoint } : {}),
      ...(elementReadFixtureState.typeTextAvailable ? { typeText: mockTypeText } : {}),
      tapPoint: mockTapPoint,
      ...(device.platform === 'web' ? { tapRef: mockTapRef } : {}),
      longPressPoint: mockLongPressPoint,
      hoverPoint: mockHoverPoint,
      ...(device.platform === 'web' ? { hoverRef: mockHoverRef } : {}),
      fillPoint: mockFillPoint,
      ...(device.platform === 'web' ? { fillRef: mockFillRef } : {}),
      ...(elementReadFixtureState.tapElementSelectorAvailable
        ? { tapElementSelector: mockTapElementSelector }
        : {}),
      ...(elementReadFixtureState.querySelectorAvailable
        ? { querySelector: mockQuerySelector }
        : {}),
      ...(elementReadFixtureState.readTouchReceiverAvailable
        ? { readTouchReceiver: mockReadTouchReceiver }
        : {}),
    }),
    [Symbol.asyncDispose]: async () => undefined,
  }) as DeviceBinding<PlatformRuntimeOperations>;
  return narrowDeviceBinding(binding, use);
}) as BindDeviceRuntime;

/**
 * Spread into a handler's params so a selector command can admit and bind. Consumed by `get` and
 * by read-only `find`, which share the bound element read.
 */
export function getRuntimeBindings(): Readonly<{
  inspectFacts: InspectDeviceRuntimeFacts;
  bindDevice: BindDeviceRuntime;
  platformServices: DaemonPlatformServices;
  androidObservation: typeof androidObservationFixture;
}> {
  return {
    inspectFacts: mockInspectElementReadFacts,
    bindDevice: mockBindElementReadRuntime,
    platformServices: daemonPlatformServicesFixture(),
    androidObservation: androidObservationFixture,
  };
}

/** The binding spies, exposed so handler tests can assert the ADR 0019 §9 one-bind invariant. */
export function runtimeBindingSpies(): Readonly<{
  inspectFacts: ReturnType<typeof vi.fn>;
  bindDevice: ReturnType<typeof vi.fn>;
}> {
  return {
    inspectFacts: mockInspectElementReadFacts as unknown as ReturnType<typeof vi.fn>,
    bindDevice: mockBindElementReadRuntime as unknown as ReturnType<typeof vi.fn>,
  };
}
