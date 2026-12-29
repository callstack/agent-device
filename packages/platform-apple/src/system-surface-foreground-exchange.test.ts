import { expect, onTestFinished, test, vi } from 'vitest';
import { withAppleRunnerProvider, type RunnerCommand } from '@agent-device/apple-runner';
import { IOS_SYSTEM_SURFACE_HOSTS } from '@agent-device/contracts/ios-system-surface';
import { IOS_SIMULATOR } from './__tests__/device-fixtures.ts';
import { createLaunchedAppleRunnerProvider, runAppleRunnerCommand } from './core/runner-client.ts';
import { createSystemSurfaceForegroundProbe } from './system-surface-foreground.ts';

const firstHost = IOS_SYSTEM_SURFACE_HOSTS[0]!;
const secondHost = IOS_SYSTEM_SURFACE_HOSTS[1]!;
const foregroundRead = {
  command: 'appState',
  appBundleId: firstHost.bundleId,
} as const;

function ok(data: Record<string, unknown> = {}) {
  return Response.json(
    { ok: true, data },
    { headers: { 'x-agent-device-runner-auth': 'required' } },
  );
}

function useProbeClock() {
  vi.useFakeTimers().setTimerTickMode('nextTimerAsync');
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const deadline = new AbortController();
    setTimeout(() => deadline.abort(new DOMException('Timed out', 'TimeoutError')), ms);
    return deadline.signal;
  });
  onTestFinished(() => {
    timeout.mockRestore();
    vi.useRealTimers();
  });
}

async function runnerFixture(
  answer: (command: RunnerCommand, signal: AbortSignal) => Response | Promise<Response> = () =>
    ok(),
) {
  const requests: RunnerCommand[] = [];
  let exitRunner: (() => void) | undefined;
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const command = JSON.parse(String(init.body)) as RunnerCommand;
    requests.push(command);
    if (command.command === 'shutdown') exitRunner?.();
    return await answer(command, init.signal!);
  });
  const provider = await createLaunchedAppleRunnerProvider(
    IOS_SIMULATOR,
    {
      endpoint: { port: 8100, http: { url: 'https://runner.invalid/command' } },
      async launch() {
        const { promise: exited, resolve: finish } = Promise.withResolvers<void>();
        exitRunner = finish;
        return {
          exited,
          output: (async function* () {
            yield '';
          })(),
          terminate: async () => finish(),
        };
      },
    },
    {},
  );
  onTestFinished(async () => {
    try {
      await provider.stop();
    } finally {
      vi.unstubAllGlobals();
    }
  });
  const session = await provider.ensure({});
  const scoped = <T>(run: () => Promise<T>) =>
    withAppleRunnerProvider(provider, { deviceId: IOS_SIMULATOR.id }, run);
  const warm = async () => {
    await scoped(() => runAppleRunnerCommand(IOS_SIMULATOR, { command: 'uptime' }));
    requests.length = 0;
  };
  const pinnedRead = (signal?: AbortSignal) =>
    scoped(() =>
      runAppleRunnerCommand(IOS_SIMULATOR, foregroundRead, {
        expectedRunnerSessionId: session.sessionId,
        foregroundProbe: true,
        signal,
      }),
    );
  return { session, provider, scoped, requests, warm, pinnedRead };
}

test('the warm probe finds the second host with one send per registry host, and ordinary reads still preflight', async () => {
  const runner = await runnerFixture((command) =>
    ok({
      applicationState:
        command.appBundleId === secondHost.bundleId ? 'runningForeground' : 'runningBackground',
    }),
  );
  await runner.warm();
  const probe = createSystemSurfaceForegroundProbe();
  await expect(
    runner.scoped(() => probe(IOS_SIMULATOR, { signal: new AbortController().signal })),
  ).resolves.toEqual({
    foreground: { kind: 'foreground', host: secondHost },
    sessionId: runner.session.sessionId,
  });
  // The probe sends every registry host's read together, then answers in registry order, so the
  // sends include the hosts the answer never waits for.
  expect(runner.requests.map(({ command, appBundleId }) => [command, appBundleId])).toEqual(
    IOS_SYSTEM_SURFACE_HOSTS.map((host) => ['appState', host.bundleId]),
  );
  expect(runner.session.commandCharges.outstandingChargeCount).toBe(0);
  runner.requests.length = 0;
  await runner.scoped(async () => {
    const expectedRunnerSessionId = runner.session.sessionId;
    await runAppleRunnerCommand(IOS_SIMULATOR, foregroundRead, { expectedRunnerSessionId });
    await runAppleRunnerCommand(
      IOS_SIMULATOR,
      { command: 'snapshot' },
      { expectedRunnerSessionId, foregroundProbe: true },
    );
    await runAppleRunnerCommand(IOS_SIMULATOR, foregroundRead, { foregroundProbe: true });
  });
  expect(runner.requests.map(({ command }) => command)).toEqual([
    'uptime',
    'appState',
    'uptime',
    'snapshot',
    'uptime',
    'appState',
  ]);
});

test('a foreground read returns the state after one connection reset without a preflight', async () => {
  let resetConnection = true;
  const runner = await runnerFixture(({ command }) => {
    if (command === 'appState' && resetConnection) {
      resetConnection = false;
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }),
      });
    }
    return ok({ applicationState: 'runningForeground' });
  });
  await runner.warm();
  useProbeClock();
  await expect(runner.pinnedRead(AbortSignal.timeout(1_000))).resolves.toMatchObject({
    applicationState: 'runningForeground',
  });
  expect(runner.requests.map(({ command }) => command)).toEqual(['appState', 'appState']);
  expect(runner.session.commandCharges.outstandingChargeCount).toBe(0);
});

test('a replacement runner receives nothing from the old probe', async () => {
  const runner = await runnerFixture();
  await runner.warm();
  const probe = createSystemSurfaceForegroundProbe(async () => {
    await runner.provider.stop();
    const replacement = await runner.provider.ensure({});
    expect(replacement.sessionId).not.toBe(runner.session.sessionId);
    await runner.warm();
    return { sessionId: runner.session.sessionId };
  });
  await expect(
    runner.scoped(() => probe(IOS_SIMULATOR, { signal: new AbortController().signal })),
  ).resolves.toEqual({
    foreground: 'unknown',
    sessionId: runner.session.sessionId,
  });
  expect(runner.requests).toEqual([]);
});

test('a foreground read timeout reports uncertain dispatch and keeps the outstanding charges', async () => {
  const { promise: sent, resolve: started } = Promise.withResolvers<void>();
  const runner = await runnerFixture((command, signal) => {
    if (command.command !== 'appState') return ok();
    started();
    return new Promise<Response>((_, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
    );
  });
  await runner.warm();
  runner.session.commandCharges.charge('outstanding');
  const deadline = new AbortController();
  const read = runner.pinnedRead(deadline.signal);
  await sent;
  expect(runner.session.commandCharges.outstandingChargeCount).toBe(2);
  deadline.abort(new DOMException('Foreground read timed out', 'TimeoutError'));
  await expect(read).rejects.toMatchObject({
    details: { reason: 'request_canceled', dispatched: 'unknown' },
  });
  expect(runner.requests.map(({ command }) => command)).toEqual(['appState']);
  expect(runner.session.commandCharges.settleTerminalEvidence('outstanding')).toBe(false);
  expect(runner.session.commandCharges.settleTerminalEvidence(runner.requests[0]!.commandId)).toBe(
    true,
  );
  expect(runner.session.commandCharges.outstandingChargeCount).toBe(1);
});

test('a lost foreground response leaves the host state unknown and the read charged', async () => {
  const runner = await runnerFixture(({ command, appBundleId }) => {
    if (command === 'appState' && appBundleId === secondHost.bundleId) {
      throw new TypeError('fetch failed');
    }
    return ok({ applicationState: 'runningBackground' });
  });
  await runner.warm();
  useProbeClock();
  const probe = createSystemSurfaceForegroundProbe();
  await expect(
    runner.scoped(() => probe(IOS_SIMULATOR, { signal: new AbortController().signal })),
  ).resolves.toEqual({ foreground: 'unknown', sessionId: runner.session.sessionId });
  const reads = runner.requests.filter(({ command }) => command === 'appState');
  expect(reads).toHaveLength(runner.requests.length);
  expect(reads.filter(({ appBundleId }) => appBundleId === firstHost.bundleId)).toHaveLength(1);
  expect(
    reads.filter(({ appBundleId }) => appBundleId === secondHost.bundleId).length,
  ).toBeGreaterThan(1);
  expect(runner.session.commandCharges.outstandingChargeCount).toBe(1);
});

test('a refused foreground read preserves the pinned session and skips status recovery', async () => {
  const runner = await runnerFixture(({ command }) => {
    if (command === 'appState') {
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
      });
    }
    return ok();
  });
  await runner.warm();
  useProbeClock();
  await expect(runner.pinnedRead(AbortSignal.timeout(1_000))).rejects.toMatchObject({
    details: { reason: 'request_canceled', dispatched: 'no' },
  });
  expect(runner.requests.length).toBeGreaterThan(1);
  expect(new Set(runner.requests.map(({ command }) => command))).toEqual(new Set(['appState']));
  expect(runner.session.commandCharges.outstandingChargeCount).toBe(0);
  await expect(
    runner.provider.ensure({ expectedRunnerSessionId: runner.session.sessionId }),
  ).resolves.toBe(runner.session);
});
