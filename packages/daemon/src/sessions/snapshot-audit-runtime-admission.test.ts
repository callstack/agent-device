import { expect, test, vi } from 'vitest';
import {
  localRuntimeOwner,
  narrowDeviceBinding,
  type DeviceBinding,
  type RuntimeFacts,
} from '@agent-device/contracts/platform-runtime';
import type { PlatformRuntimeOperations } from '@agent-device/contracts/platform-runtime-operations';
import {
  type CaptureSnapshotInput,
  type SnapshotResult,
  snapshotRuntimeOperationFacts,
} from '@agent-device/contracts/snapshot-runtime';
import { deviceShape } from '@agent-device/kernel/device';
import { WEB_DESKTOP_DEVICE } from '@agent-device/test-kit';
import { daemonPlatformServicesFixture } from '../__tests__/support/platform-services-fixture.ts';
import { makeSession } from '../__tests__/support/session-factories.ts';
import { makeSessionStore } from '../__tests__/support/store-factory.ts';
import type {
  BindDeviceRuntime,
  InspectDeviceRuntimeFacts,
} from '../core/request-runtime-binding.ts';
import { unavailableDeviceRuntimeGateway } from '../__tests__/support/unavailable-device-runtime-gateway.ts';
import { commandSurfaceWithMembers } from '../__tests__/support/command-surface-override-fake.ts';
import { forwardingCreateCommandSurface } from '../__tests__/support/command-surface-fake.ts';
import { dispatchSnapshotAuditViaRuntime } from './snapshot-audit-runtime.ts';
import { dispatchSnapshotViaRuntime } from './snapshot-runtime.ts';

const available = Object.freeze({ available: true } as const);

const auditCreateCommandSurface = commandSurfaceWithMembers((config) => ({
  capture: {
    auditSnapshot: async (options) => {
      await config.backend.captureSnapshot?.(
        {
          session: options.session ?? 'default',
          requestId: options.requestId,
          signal: options.signal ?? config.signal,
        },
        { includeRects: true },
      );
      return {
        findings: [],
        guidance: {},
        checks: { snapshot: 'complete' },
        limitations: [],
      };
    },
  },
}));

test('web audit carries rect capture intent to its bound owner and ordinary snapshots do not', async () => {
  const sessionName = 'web-audit-runtime';
  const sessionStore = makeSessionStore('agent-device-web-audit-runtime-');
  const session = makeSession(sessionName, { device: WEB_DESKTOP_DEVICE });
  sessionStore.publish(sessionName, session);
  const device = session.device;
  const baseFacts = await unavailableDeviceRuntimeGateway.inspectFacts(device);
  const facts: RuntimeFacts<PlatformRuntimeOperations> = {
    device: { ...deviceShape(device), providerMode: 'local' },
    operations: {
      ...baseFacts.operations,
      ...snapshotRuntimeOperationFacts({
        capture: available,
        customActions: available,
        withoutActiveApp: available,
      }),
    },
  };
  const captures: CaptureSnapshotInput[] = [];
  const snapshot: SnapshotResult = {
    backend: 'web',
    producer: 'agent-browser',
    nodes: [
      {
        index: 0,
        ref: 'e1',
        depth: 0,
        type: 'button',
        rect: { x: 0, y: 0, width: 80, height: 40 },
      },
      {
        index: 1,
        ref: 'e2',
        depth: 0,
        type: 'button',
        label: 'Save',
        rect: { x: 0, y: 50, width: 80, height: 40 },
      },
      {
        index: 2,
        ref: 'e3',
        depth: 0,
        type: 'button',
        label: 'Save',
        rect: { x: 0, y: 100, width: 80, height: 40 },
      },
      {
        index: 3,
        ref: 'e4',
        depth: 0,
        type: 'link',
        rect: { x: 0, y: 150, width: 80, height: 40 },
      },
    ],
    truncated: false,
  };
  const capture = vi.fn(async (input: CaptureSnapshotInput) => {
    captures.push(input);
    return snapshot;
  });
  const binding: DeviceBinding<PlatformRuntimeOperations> = {
    device,
    owner: localRuntimeOwner('web'),
    facts,
    operations: {
      captureSnapshot: capture,
      captureSnapshotWithCustomActions: capture,
      captureSnapshotWithoutActiveApp: capture,
    },
    [Symbol.asyncDispose]: async () => {},
  };
  const inspectFacts: InspectDeviceRuntimeFacts = async () => facts;
  const bindDevice: BindDeviceRuntime = async (_device, use) => narrowDeviceBinding(binding, use);
  const platformServices = daemonPlatformServicesFixture();
  const routeParams = {
    createCommandSurface: auditCreateCommandSurface,
    sessionName,
    logPath: '/tmp/web-audit-runtime.log',
    sessionStore,
    inspectFacts,
    bindDevice,
    platformServices,
  };

  const auditResponse = await dispatchSnapshotAuditViaRuntime({
    ...routeParams,
    req: { command: 'audit', positionals: [], token: 'test-token', session: sessionName },
  });

  expect(auditResponse.ok).toBe(true);
  expect(captures[0]?.options?.includeRects).toBe(true);

  const snapshotResponse = await dispatchSnapshotViaRuntime({
    ...routeParams,
    createCommandSurface: forwardingCreateCommandSurface,
    req: { command: 'snapshot', positionals: [], token: 'test-token', session: sessionName },
  });

  expect(snapshotResponse.ok).toBe(true);
  expect(captures[1]?.options?.includeRects).toBeUndefined();
});
