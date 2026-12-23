import {
  bindTestCommandHost,
  createTestHostEnvironment,
  deviceClaimFilePath,
} from '@agent-device/test-kit';
import { daemonPlatformServicesFixture } from '../../../../__tests__/support/platform-services-fixture.ts';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { LeaseLifecycleProvider } from '@agent-device/contracts/device';
import { createDaemonIdleReap } from '../../../server/daemon-idle-reap.ts';
import {
  sessionCloseShutdownFixture,
  type SessionState,
} from './session-close-shutdown.fixtures.ts';
import { fakeCreateCommandSurface } from '../../../../__tests__/support/command-surface-fake.ts';
import { lifecycleOperationsSpy } from '../../../../__tests__/support/lifecycle-operations-spy.ts';

bindTestCommandHost();

const {
  acquireDeviceClaim,
  AppError,
  flushDiagnosticsToSessionFile,
  fs,
  handleSessionCommands,
  inspectDeviceClaims,
  LeaseRegistry,
  makeSession,
  makeSessionStore,
  mkdtempForTestSync,
  noopInvoke,
  path,
  resetSessionCloseShutdownMocks,
  withDiagnosticsScope,
} = sessionCloseShutdownFixture;

// #4237: a close whose cleanup failed withheld the device claim but retired the session, so a
// retried close answered SESSION_NOT_FOUND and only a daemon restart freed the device.

const device = {
  platform: 'android' as const,
  id: 'emulator-5590',
  name: 'Pixel 6 Pro',
  kind: 'emulator' as const,
  booted: true,
};

let claimsRoot: string;
let previousClaimsDir: string | undefined;

beforeEach(() => {
  resetSessionCloseShutdownMocks();
  claimsRoot = mkdtempForTestSync('agent-device-session-close-claim-retry-');
  previousClaimsDir = process.env.AGENT_DEVICE_CLAIMS_DIR;
  process.env.AGENT_DEVICE_CLAIMS_DIR = claimsRoot;
});

afterEach(() => {
  if (previousClaimsDir === undefined) delete process.env.AGENT_DEVICE_CLAIMS_DIR;
  else process.env.AGENT_DEVICE_CLAIMS_DIR = previousClaimsDir;
  fs.rmSync(claimsRoot, { recursive: true, force: true });
});

function claimDevice(
  sessionStore: ReturnType<typeof makeSessionStore>,
  session: string,
  target: SessionState['device'] = device,
): ReturnType<typeof acquireDeviceClaim> {
  return acquireDeviceClaim({
    env: process.env,
    device: target,
    session,
    workspace: process.cwd(),
    stateDir: sessionStore.resolveDaemonStateDir(),
    reconcileOrphanedDeviceClaim: async () => ({ status: 'retained', reason: 'test-no-recovery' }),
  });
}

type LeaseRegistryInstance = InstanceType<typeof LeaseRegistry>;

async function openSession(
  sessionName: string,
  options: Readonly<{
    claim?: false;
    device?: SessionState['device'];
    sessionStore?: ReturnType<typeof makeSessionStore>;
    lease?: Readonly<{ registry: LeaseRegistryInstance; retainOnClose?: true }>;
    scriptPublication?: SessionState['scriptPublication'];
  }> = {},
) {
  const sessionStore = options.sessionStore ?? makeSessionStore();
  const target = options.device ?? device;
  const acquired =
    options.claim === false ? undefined : await claimDevice(sessionStore, sessionName, target);
  if (acquired && acquired.status !== 'acquired') {
    throw new Error('expected the test session to acquire a device claim');
  }
  const lease = options.lease?.registry.allocateLease({
    tenantId: 'tenant-a',
    runId: 'run-1',
    leaseBackend: 'android-instance',
    deviceKey: 'android:' + target.id,
    ...(options.lease.retainOnClose ? { retainOnClose: true } : {}),
  });
  sessionStore.publish(sessionName, {
    ...makeSession(sessionName, target),
    appBundleId: 'com.example.app',
    ...(acquired ? { deviceClaim: acquired.ownership } : {}),
    ...(options.scriptPublication ? { scriptPublication: options.scriptPublication } : {}),
    ...(lease
      ? {
          lease: {
            leaseId: lease.leaseId,
            tenantId: lease.tenantId,
            runId: lease.runId,
            backend: lease.backend,
            deviceKey: lease.deviceKey,
          },
        }
      : {}),
  });
  return sessionStore;
}

function close(
  sessionStore: ReturnType<typeof makeSessionStore>,
  sessionName: string,
  loader: ReturnType<typeof lifecycleOperationsSpy>['loader'],
  options: Readonly<{
    leaseRegistry?: LeaseRegistryInstance;
    leaseLifecycleProvider?: LeaseLifecycleProvider;
    saveScript?: true;
    app?: string;
    observeLocalAndroidAdbSerials?: () => Promise<readonly string[] | undefined>;
  }> = {},
) {
  return handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(
      options.observeLocalAndroidAdbSerials
        ? { observeLocalAndroidAdbSerials: options.observeLocalAndroidAdbSerials }
        : {},
    ),
    lifecycleOperationsLoader: loader,
    req: {
      token: 't',
      session: sessionName,
      command: 'close',
      positionals: options.app ? [options.app] : [],
      flags: options.saveScript ? { saveScript: true } : {},
    },
    sessionName,
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    sessionStore,
    ...(options.leaseRegistry ? { leaseRegistry: options.leaseRegistry } : {}),
    ...(options.leaseLifecycleProvider
      ? { leaseLifecycleProvider: options.leaseLifecycleProvider }
      : {}),
    invoke: noopInvoke,
  });
}

function diagnosticPhases(logPath: string): string[] {
  if (!fs.existsSync(logPath)) return [];
  return fs
    .readFileSync(logPath, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line).phase);
}

const cleanupIncomplete = {
  code: 'COMMAND_FAILED',
  details: expect.objectContaining({
    reason: 'session_cleanup_incomplete',
    failedSteps: ['application_lifecycle'],
  }),
};

const wifiDevice = { ...device, id: '192.0.2.10:5555', kind: 'device' as const };
const movedDevice = { ...wifiDevice, id: '192.0.2.11:5555' };
const pidofFailure = new AppError('COMMAND_FAILED', 'Could not read process state', {
  reason: 'android-process-probe-unavailable',
});

test('plain close releases the last device claim when adb confirms an empty inventory', async () => {
  const name = 'last-adb-serial';
  const sessionStore = await openSession(name, { device: wifiDevice });
  const { loader } = lifecycleOperationsSpy({
    closeApplication: async () => {
      throw pidofFailure;
    },
  });

  await expect(
    close(sessionStore, name, loader, { observeLocalAndroidAdbSerials: async () => [] }),
  ).resolves.toMatchObject({ ok: true, data: { session: name } });
  expect(sessionStore.get(name)).toBeUndefined();
  expect(inspectDeviceClaims({ serial: wifiDevice.id }, process.env)).toEqual([]);
});

test('plain close retires only the session and claim for a serial that left local adb', async () => {
  const sessionName = 'vanished-adb-serial';
  const sessionStore = await openSession(sessionName, { device: wifiDevice });
  await openSession('other-session', { device: movedDevice, sessionStore });
  const { loader, finalizeApplicationClose } = lifecycleOperationsSpy({
    closeApplication: async () => {
      throw pidofFailure;
    },
  });
  const observeLocalAndroidAdbSerials = vi.fn(async () => [movedDevice.id]);

  await expect(
    close(sessionStore, sessionName, loader, { observeLocalAndroidAdbSerials }),
  ).resolves.toMatchObject({ ok: true, data: { session: sessionName } });

  expect(finalizeApplicationClose).toHaveBeenCalledOnce();
  expect(sessionStore.get(sessionName)).toBeUndefined();
  expect(inspectDeviceClaims({ serial: wifiDevice.id }, process.env)).toEqual([]);
  expect(sessionStore.get('other-session')?.device.id).toBe(movedDevice.id);
  expect(inspectDeviceClaims({ serial: movedDevice.id }, process.env)[0]?.claim?.session).toBe(
    'other-session',
  );
});

test.each([
  { condition: 'still listed', serials: [wifiDevice.id], error: pidofFailure },
  { condition: 'of unknown presence', serials: undefined, error: pidofFailure },
  {
    condition: 'absent but the app-stop failure has no typed reason',
    serials: [movedDevice.id],
    error: new AppError('COMMAND_FAILED', pidofFailure.message),
  },
])(
  'plain close keeps the session and claim when the serial is $condition',
  async ({ serials, error }) => {
    const sessionName = 'retain-adb-serial';
    const sessionStore = await openSession(sessionName, { device: wifiDevice });
    const { loader } = lifecycleOperationsSpy({
      closeApplication: async () => {
        throw error;
      },
    });

    await expect(
      close(sessionStore, sessionName, loader, {
        observeLocalAndroidAdbSerials: async () => serials,
      }),
    ).rejects.toBe(error);

    expect(sessionStore.get(sessionName)).toBeDefined();
    expect(inspectDeviceClaims({ serial: wifiDevice.id }, process.env)[0]?.claim?.session).toBe(
      sessionName,
    );
  },
);

test('close preserves its app-stop error if the session retires during the inventory read', async () => {
  const name = 'retired-during-inventory';
  const sessionStore = await openSession(name, { device: wifiDevice, claim: false });
  const ref = sessionStore.lookup(name)!;
  const { loader } = lifecycleOperationsSpy({
    closeApplication: async () => {
      throw pidofFailure;
    },
  });
  const observeLocalAndroidAdbSerials = vi.fn(async () => {
    sessionStore.retire(ref);
    return [movedDevice.id];
  });

  await expect(close(sessionStore, name, loader, { observeLocalAndroidAdbSerials })).rejects.toBe(
    pidofFailure,
  );
  expect(observeLocalAndroidAdbSerials).toHaveBeenCalledOnce();
});

test('close fences the lease when its durable claim has no attributable owner', async () => {
  const sessionName = 'close-unattributable-claim';
  const leaseRegistry = new LeaseRegistry();
  const sessionStore = await openSession(sessionName, { lease: { registry: leaseRegistry } });
  const claimKey = sessionStore.get(sessionName)?.deviceClaim?.deviceKey;
  if (!claimKey) throw new Error('expected a durable claim');
  fs.writeFileSync(deviceClaimFilePath(claimKey), '{corrupt');
  const { loader } = lifecycleOperationsSpy();

  const refusal = {
    reason: 'DEVICE_LEASE_BUSY',
    releaseStatus: 'unknown',
    releaseReason: 'device-claim-release-unconfirmed',
  };
  await expect(close(sessionStore, sessionName, loader, { leaseRegistry })).rejects.toMatchObject({
    details: refusal,
  });
  expect(sessionStore.get(sessionName)).toBeDefined();
  expect(() =>
    leaseRegistry.allocateLease({
      tenantId: 'tenant-a',
      runId: 'run-1',
      leaseBackend: 'android-instance',
      deviceKey: 'android:' + device.id,
    }),
  ).toThrow(expect.objectContaining({ details: expect.objectContaining(refusal) }));
});

test('a retried close reruns the failed cleanup and then releases the device claim', async () => {
  const sessionName = 'close-retry-releases-claim';
  const sessionStore = await openSession(sessionName);
  const { loader, finalizeApplicationClose } = lifecycleOperationsSpy();
  finalizeApplicationClose.mockRejectedValueOnce(
    new AppError('COMMAND_FAILED', 'adb timed out after 5000ms'),
  );

  await expect(close(sessionStore, sessionName, loader)).rejects.toMatchObject(cleanupIncomplete);
  expect(sessionStore.get(sessionName)).toBeDefined();
  expect(inspectDeviceClaims({ serial: device.id }, process.env)[0]?.claim?.session).toBe(
    sessionName,
  );

  const retried = await close(sessionStore, sessionName, loader);

  expect(retried).toMatchObject({ ok: true, data: { session: sessionName } });
  expect(finalizeApplicationClose).toHaveBeenCalledTimes(2);
  expect(sessionStore.get(sessionName)).toBeUndefined();
  expect(inspectDeviceClaims({ serial: device.id }, process.env)).toEqual([]);
  await expect(claimDevice(sessionStore, 'next-session')).resolves.toMatchObject({
    status: 'acquired',
  });
});

test('a retried bare close of an attached app still skips the app close', async () => {
  const sessionName = 'close-retry-attached';
  const sessionStore = await openSession(sessionName);
  sessionStore.get(sessionName)!.appProvenance = 'attached';
  const closeApplication = vi.fn(async () => {});
  const { loader, finalizeApplicationClose } = lifecycleOperationsSpy({ closeApplication });
  finalizeApplicationClose.mockRejectedValueOnce(
    new AppError('COMMAND_FAILED', 'adb timed out after 5000ms'),
  );

  await expect(close(sessionStore, sessionName, loader)).rejects.toMatchObject(cleanupIncomplete);
  const retried = await close(sessionStore, sessionName, loader);

  expect(retried).toMatchObject({ ok: true, data: { session: sessionName } });
  expect(closeApplication).not.toHaveBeenCalled();
  expect(finalizeApplicationClose).toHaveBeenCalledTimes(2);
  expect(sessionStore.get(sessionName)).toBeUndefined();
  expect(inspectDeviceClaims({ serial: device.id }, process.env)).toEqual([]);
});

test('a close whose cleanup keeps failing keeps the session closable and the device claimed', async () => {
  const sessionName = 'close-retry-still-failing';
  const sessionStore = await openSession(sessionName);
  const { loader, finalizeApplicationClose } = lifecycleOperationsSpy();
  finalizeApplicationClose.mockRejectedValue(
    new AppError('COMMAND_FAILED', 'adb timed out after 5000ms'),
  );

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    await expect(close(sessionStore, sessionName, loader)).rejects.toMatchObject(cleanupIncomplete);
    expect(finalizeApplicationClose).toHaveBeenCalledTimes(attempt);
    expect(sessionStore.get(sessionName)).toBeDefined();
  }

  const [claim] = inspectDeviceClaims({ serial: device.id }, process.env);
  expect(claim?.classification).toBe('live');
  expect(claim?.claim?.session).toBe(sessionName);
  await expect(claimDevice(sessionStore, 'next-session')).resolves.toMatchObject({
    status: 'conflict',
  });
});

test('a leased session keeps its lease until a retried close confirms the cleanup', async () => {
  const sessionName = 'close-retry-keeps-lease';
  const leaseRegistry = new LeaseRegistry();
  const sessionStore = await openSession(sessionName, { lease: { registry: leaseRegistry } });
  const { loader, finalizeApplicationClose } = lifecycleOperationsSpy();
  finalizeApplicationClose.mockRejectedValueOnce(
    new AppError('COMMAND_FAILED', 'adb timed out after 5000ms'),
  );

  await expect(close(sessionStore, sessionName, loader, { leaseRegistry })).rejects.toMatchObject(
    cleanupIncomplete,
  );
  expect(leaseRegistry.listActiveLeases()).toHaveLength(1);

  const retried = await close(sessionStore, sessionName, loader, { leaseRegistry });

  expect(retried).toMatchObject({ ok: true });
  expect(leaseRegistry.listActiveLeases()).toHaveLength(0);
  expect(inspectDeviceClaims({ serial: device.id }, process.env)).toEqual([]);
});

// Only a withheld claim keeps the session. Without one, a failed close retires the session as it
// always did, so no kept session is left that the retry hint could not close.
test.each([
  { lease: 'released on close', retainOnClose: undefined, activeLeases: 0 },
  { lease: 'retained on close', retainOnClose: true as const, activeLeases: 1 },
])(
  'a failed close retires a leased session without a claim (lease $lease)',
  async ({ retainOnClose, activeLeases }) => {
    const sessionName = 'close-failure-claimless-lease';
    const leaseRegistry = new LeaseRegistry();
    const sessionStore = await openSession(sessionName, {
      claim: false,
      lease: { registry: leaseRegistry, ...(retainOnClose ? { retainOnClose } : {}) },
    });
    const { loader, finalizeApplicationClose } = lifecycleOperationsSpy();
    finalizeApplicationClose.mockRejectedValueOnce(
      new AppError('COMMAND_FAILED', 'adb timed out after 5000ms'),
    );

    await expect(close(sessionStore, sessionName, loader, { leaseRegistry })).rejects.toMatchObject(
      cleanupIncomplete,
    );

    expect(sessionStore.get(sessionName)).toBeUndefined();
    expect(leaseRegistry.listActiveLeases()).toHaveLength(activeLeases);
  },
);

test('after a close --save-script publishes and its cleanup fails, a plain close releases the claim', async () => {
  const sessionName = 'close-save-script-retry';
  const scriptPath = path.join(mkdtempForTestSync('agent-device-close-retry-script-'), 'flow.ad');
  const sessionStore = await openSession(sessionName, {
    scriptPublication: {
      kind: 'authoring',
      status: 'armed',
      target: { kind: 'explicit', path: scriptPath, force: false },
    },
  });
  const { loader, finalizeApplicationClose } = lifecycleOperationsSpy();
  finalizeApplicationClose.mockRejectedValueOnce(
    new AppError('COMMAND_FAILED', 'adb timed out after 5000ms'),
  );

  await expect(
    close(sessionStore, sessionName, loader, { saveScript: true }),
  ).rejects.toMatchObject(cleanupIncomplete);
  expect(fs.existsSync(scriptPath)).toBe(true);
  await expect(
    close(sessionStore, sessionName, loader, { saveScript: true }),
  ).rejects.toMatchObject({
    code: 'INVALID_ARGS',
  });
  expect(sessionStore.get(sessionName)).toBeDefined();

  await expect(close(sessionStore, sessionName, loader)).resolves.toMatchObject({ ok: true });
  expect(inspectDeviceClaims({ serial: device.id }, process.env)).toEqual([]);
});

// A failed provider release keeps a claimless session for its own retry. The cleanup failure report,
// whose hint says the session was retired, is built only once the close does retire the session.
test.each([
  { failure: 'only the lease release fails', cleanupFails: false },
  { failure: 'cleanup and the lease release fail', cleanupFails: true },
])(
  'a claimless close where $failure keeps the session without a retired-session report',
  async ({ cleanupFails }) => {
    const sessionName = 'close-lease-release-failure';
    const leaseRegistry = new LeaseRegistry();
    const sessionStore = await openSession(sessionName, {
      claim: false,
      lease: { registry: leaseRegistry },
    });
    const { loader, finalizeApplicationClose } = lifecycleOperationsSpy();
    if (cleanupFails) {
      finalizeApplicationClose.mockRejectedValueOnce(
        new AppError('COMMAND_FAILED', 'adb timed out after 5000ms'),
      );
    }
    const release = vi
      .fn<NonNullable<LeaseLifecycleProvider['release']>>()
      .mockRejectedValueOnce(new AppError('COMMAND_FAILED', 'provider unreachable'))
      .mockResolvedValue({ release: 'confirmed' });
    const options = { leaseRegistry, leaseLifecycleProvider: { release } };
    const diagnosticsLogPath = path.join(claimsRoot, 'diagnostics.ndjson');

    const failed = await withDiagnosticsScope(
      { session: sessionName, command: 'close', logPath: diagnosticsLogPath },
      async () => {
        const response = await close(sessionStore, sessionName, loader, options);
        flushDiagnosticsToSessionFile({ force: true });
        return response;
      },
    );

    expect(failed).toMatchObject({ ok: false, error: { code: 'COMMAND_FAILED', retriable: true } });
    expect(sessionStore.get(sessionName)).toBeDefined();
    expect(diagnosticPhases(diagnosticsLogPath)).not.toContain('session_close_cleanup_failed');

    await expect(close(sessionStore, sessionName, loader, options)).resolves.toMatchObject({
      ok: true,
    });
    expect(sessionStore.get(sessionName)).toBeUndefined();
    expect(leaseRegistry.listActiveLeases()).toHaveLength(0);
  },
);

// A platform-close failure is the error the caller gets, but it must not hide the cleanup failures
// that the same close ran into: they are still reported, whether the session is kept or retired.
test.each([
  { session: 'a claimed session', claim: undefined, kept: true },
  { session: 'a claimless session', claim: false as const, kept: false },
])(
  'a failed platform close still reports cleanup failures for $session',
  async ({ claim, kept }) => {
    const sessionName = 'close-platform-and-cleanup-failure';
    const sessionStore = await openSession(sessionName, claim === false ? { claim } : {});
    const platformCloseError = new AppError('DEVICE_UNAVAILABLE', 'platform close failed', {
      reason: 'device_disconnected',
    });
    const { loader, finalizeApplicationClose } = lifecycleOperationsSpy({
      closeApplication: async () => {
        throw platformCloseError;
      },
    });
    finalizeApplicationClose.mockRejectedValueOnce(
      new AppError('COMMAND_FAILED', 'adb timed out after 5000ms'),
    );
    const diagnosticsLogPath = path.join(claimsRoot, 'diagnostics.ndjson');

    const thrown = await withDiagnosticsScope(
      { session: sessionName, command: 'close', logPath: diagnosticsLogPath },
      async () => {
        const caught = await close(sessionStore, sessionName, loader, {
          app: 'com.example.app',
        }).catch((error: unknown) => error);
        flushDiagnosticsToSessionFile({ force: true });
        return caught;
      },
    );

    expect(thrown).toBe(platformCloseError);
    expect(diagnosticPhases(diagnosticsLogPath)).toContain('session_close_cleanup_failed');
    expect(sessionStore.get(sessionName) !== undefined).toBe(kept);
  },
);

/** Whether the daemon idle reap fires after one idle window over this store's sessions. */
function idleReapFires(sessionStore: ReturnType<typeof makeSessionStore>): boolean {
  const onIdleReap = vi.fn();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const reap = createDaemonIdleReap({
    sessionStore,
    getInFlightRequestCount: () => 0,
    hasRetainedLeases: () => false,
    onIdleReap,
    env: { AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: '1000' },
  });
  try {
    reap.noteActivity();
    vi.advanceTimersByTime(1_000);
  } finally {
    reap.close();
    vi.useRealTimers();
  }
  return onIdleReap.mock.calls.length > 0;
}

// With session idle expiry off (the default), daemon idle reap is what ends an abandoned daemon, and
// its shutdown teardown retries the cleanup. A session kept by a failed close must not pin the daemon
// open, or nothing would ever free its device without a manual close.
test('a session kept by a failed close lets the daemon idle reap fire, while an open session blocks it', async () => {
  const sessionName = 'close-failure-idle-reap';
  const sessionStore = await openSession(sessionName);
  expect(idleReapFires(sessionStore)).toBe(false);

  const { loader, finalizeApplicationClose } = lifecycleOperationsSpy();
  finalizeApplicationClose.mockRejectedValue(
    new AppError('COMMAND_FAILED', 'adb timed out after 5000ms'),
  );
  await expect(close(sessionStore, sessionName, loader)).rejects.toMatchObject(cleanupIncomplete);
  expect(sessionStore.get(sessionName)).toBeDefined();

  expect(idleReapFires(sessionStore)).toBe(true);
});

test('a session reopened after a failed close blocks the daemon idle reap again', async () => {
  const sessionName = 'close-failure-reopen';
  const sessionStore = await openSession(sessionName);
  const { loader, finalizeApplicationClose } = lifecycleOperationsSpy();
  finalizeApplicationClose.mockRejectedValueOnce(
    new AppError('COMMAND_FAILED', 'adb timed out after 5000ms'),
  );
  await expect(close(sessionStore, sessionName, loader)).rejects.toMatchObject(cleanupIncomplete);

  const reopened = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    lifecycleOperationsLoader: loader,
    req: {
      token: 't',
      session: sessionName,
      command: 'open',
      positionals: ['com.example.app'],
      flags: {},
    },
    sessionName,
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    sessionStore,
    invoke: noopInvoke,
  });

  expect(reopened).toMatchObject({ ok: true });
  expect(idleReapFires(sessionStore)).toBe(false);
});

// Every session a close keeps after running its teardown is marked, whichever step failed: here the
// teardown is clean and only the provider lease release fails, on a session that holds a claim.
test('a claimed session kept by a failed lease release lets the daemon idle reap fire', async () => {
  const sessionName = 'close-lease-release-failure-claimed';
  const leaseRegistry = new LeaseRegistry();
  const sessionStore = await openSession(sessionName, { lease: { registry: leaseRegistry } });
  const { loader } = lifecycleOperationsSpy();
  const release = vi
    .fn<NonNullable<LeaseLifecycleProvider['release']>>()
    .mockRejectedValue(new AppError('COMMAND_FAILED', 'provider unreachable'));

  const failed = await close(sessionStore, sessionName, loader, {
    leaseRegistry,
    leaseLifecycleProvider: { release },
  });

  expect(failed).toMatchObject({ ok: false, error: { retriable: true } });
  expect(sessionStore.get(sessionName)?.deviceClaim).toBeDefined();
  expect(idleReapFires(sessionStore)).toBe(true);
});
