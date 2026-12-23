import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createAgentDeviceClient } from '@agent-device/client';
import { normalizeAgentDeviceError } from '@agent-device/kernel/errors';
import { skipWhenLoopbackUnavailable } from '@agent-device/test-kit';
import { PROVIDER_SCENARIO_IOS_SIMULATOR } from './fixtures.ts';
import { createProviderScenarioHarness } from './harness.ts';
import { createProviderScenarioProxy } from './harness-proxy.ts';
import { createRecordingAppleToolProvider, simctlListDevicesResult } from './providers.ts';

test('provider-inventory Apple logs doctor stays on the scoped Apple tool provider', async () => {
  const appleTool = createRecordingAppleToolProvider({
    simctl: async (args) => {
      const devices = simctlListDevicesResult(args, 'com.apple.CoreSimulator.SimRuntime.iOS-18-0', [
        { name: 'iPhone 15', udid: PROVIDER_SCENARIO_IOS_SIMULATOR.id },
      ]);
      if (devices) return devices;
      if (args.join(' ') === 'listapps sim-1') {
        return {
          stdout: '{"com.example.demo":{"CFBundleDisplayName":"Demo"}}',
          stderr: '',
          exitCode: 0,
        };
      }
      if (args[0] === 'launch') return { stdout: '', stderr: '', exitCode: 0 };
      assert.deepEqual(args, ['help']);
      return { stdout: 'simctl help', stderr: '', exitCode: 0 };
    },
  });
  const daemon = await createProviderScenarioHarness({
    appleToolProvider: () => appleTool.provider,
    deviceInventoryProvider: async () => [PROVIDER_SCENARIO_IOS_SIMULATOR],
  });
  try {
    const selection = {
      platform: 'ios' as const,
      udid: PROVIDER_SCENARIO_IOS_SIMULATOR.id,
    };
    await daemon.client().apps.open({ app: 'com.example.demo', ...selection });
    const result = await daemon.client().observability.logs({
      action: 'doctor',
      ...selection,
    });
    assert.equal((result.checks as { simctlAvailable?: boolean }).simctlAvailable, true);
    assert.ok(
      appleTool.calls.some((call) => call[0] === 'simctl' && call[1] === 'help'),
      JSON.stringify(appleTool.calls),
    );
  } finally {
    await daemon.close();
  }
});

test('logs read pages the session app log through the client from a cursor a mark returned', async () => {
  const appleTool = createRecordingAppleToolProvider({
    simctl: async (args) => {
      const devices = simctlListDevicesResult(args, 'com.apple.CoreSimulator.SimRuntime.iOS-18-0', [
        { name: 'iPhone 15', udid: PROVIDER_SCENARIO_IOS_SIMULATOR.id },
      ]);
      if (devices) return devices;
      if (args.join(' ') === 'listapps sim-1') {
        return {
          stdout: '{"com.example.demo":{"CFBundleDisplayName":"Demo"}}',
          stderr: '',
          exitCode: 0,
        };
      }
      assert.equal(args[0], 'launch');
      return { stdout: '', stderr: '', exitCode: 0 };
    },
  });
  const daemon = await createProviderScenarioHarness({
    appleToolProvider: () => appleTool.provider,
    deviceInventoryProvider: async () => [PROVIDER_SCENARIO_IOS_SIMULATOR],
  });
  try {
    const selection = {
      platform: 'ios' as const,
      udid: PROVIDER_SCENARIO_IOS_SIMULATOR.id,
    };
    const logs = daemon.client().observability.logs;
    await daemon.client().apps.open({ app: 'com.example.demo', ...selection });
    const first = await logs({ action: 'mark', message: 'first', ...selection });
    await logs({ action: 'mark', message: 'second', ...selection });

    const page = await logs({ action: 'read', cursor: first.cursor, ...selection });
    assert.deepEqual(
      page.entries.map((entry) => [entry.kind, entry.message]),
      [['mark', 'second']],
    );
    assert.equal(page.active, false);
    assert.equal(page.nextCursor, undefined);

    const whole = await logs({ action: 'read', limit: 1, ...selection });
    assert.equal(whole.entries[0]?.message, 'first');
    assert.equal(whole.nextCursor, first.cursor);
  } finally {
    await daemon.close();
  }
});

test('remote proxy logs read isolates retained logs across session reuse and colliding names', async (t) => {
  if (await skipWhenLoopbackUnavailable(t, 'remote proxy logs read isolation coverage')) return;

  const secondSimulator = {
    ...PROVIDER_SCENARIO_IOS_SIMULATOR,
    id: 'sim-2',
    name: 'iPhone 15 Pro',
  };
  const appleTool = createRecordingAppleToolProvider({
    simctl: async (args) => {
      const devices = simctlListDevicesResult(args, 'com.apple.CoreSimulator.SimRuntime.iOS-18-0', [
        { name: PROVIDER_SCENARIO_IOS_SIMULATOR.name, udid: PROVIDER_SCENARIO_IOS_SIMULATOR.id },
        { name: secondSimulator.name, udid: secondSimulator.id },
      ]);
      if (devices) return devices;
      if (args[0] === 'listapps') {
        return {
          stdout: '{"com.example.demo":{"CFBundleDisplayName":"Demo"}}',
          stderr: '',
          exitCode: 0,
        };
      }
      if (args[0] === 'launch' || args[0] === 'terminate') {
        return { stdout: '', stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    },
  });
  const daemon = await createProviderScenarioHarness({
    appleToolProvider: () => appleTool.provider,
    appleRunnerProvider: () => ({
      hasLiveSession: () => true,
      runCommand: async (_device, command) => {
        assert.equal(command.command, 'snapshot');
        return { nodes: [] };
      },
    }),
    deviceInventoryProvider: async () => [PROVIDER_SCENARIO_IOS_SIMULATOR, secondSimulator],
  });
  const proxy = await createProviderScenarioProxy(daemon, { clientToken: 'proxy-logs-token' });
  try {
    const remoteClient = (session: string) =>
      createAgentDeviceClient({
        daemonBaseUrl: proxy.baseUrl,
        daemonAuthToken: 'proxy-logs-token',
        session,
      });

    const firstSelection = { platform: 'ios' as const, udid: PROVIDER_SCENARIO_IOS_SIMULATOR.id };
    const secondSelection = { platform: 'ios' as const, udid: secondSimulator.id };

    const sessionA = remoteClient('tenant:a/b');
    const sessionColliding = remoteClient('tenant_a_b');
    await sessionA.apps.open({ app: 'com.example.demo', ...firstSelection });
    const marked = await sessionA.observability.logs({
      action: 'mark',
      message: 'tenant-a-secret',
      ...firstSelection,
    });
    assert.ok(marked.cursor);

    // Colliding sanitized session name opens concurrently on another device and cannot see tenant:a/b's log.
    await sessionColliding.apps.open({ app: 'com.example.demo', ...secondSelection });
    const collidingPage = await sessionColliding.observability.logs({
      action: 'read',
      ...secondSelection,
    });
    assert.deepEqual(collidingPage.entries, []);
    await assert.rejects(
      async () =>
        await sessionColliding.observability.logs({
          action: 'read',
          cursor: marked.cursor,
          ...secondSelection,
        }),
      (error: unknown) =>
        normalizeAgentDeviceError(error).details?.reason === 'APP_LOG_CURSOR_EXPIRED',
    );
    await sessionColliding.sessions.close();

    // Closing and reopening the exact same session name starts a fresh lifetime with an empty log.
    await sessionA.sessions.close();
    const reopenedA = remoteClient('tenant:a/b');
    await reopenedA.apps.open({ app: 'com.example.demo', ...firstSelection });
    const reopenedPage = await reopenedA.observability.logs({
      action: 'read',
      ...firstSelection,
    });
    assert.deepEqual(reopenedPage.entries, []);
    await assert.rejects(
      async () =>
        await reopenedA.observability.logs({
          action: 'read',
          cursor: marked.cursor,
          ...firstSelection,
        }),
      (error: unknown) =>
        normalizeAgentDeviceError(error).details?.reason === 'APP_LOG_CURSOR_EXPIRED',
    );
    await reopenedA.sessions.close();
  } finally {
    await proxy.close();
    await daemon.close();
  }
});
