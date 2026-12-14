import { bindTestCommandHost, installFakeManagedAgentBrowser } from '@agent-device/test-kit';
// The owned-process record when sessions of one daemon open and close at overlapping times. The
// fleet decides whether a close may clear the record, so these cases hold one session's open at an
// explicit gate and close another session around it.
import assert from 'node:assert/strict';
import { beforeEach, expect, test, vi } from 'vitest';
import {
  withCommandExecutorOverride,
  type CommandExecutorOverride,
} from '@agent-device/host-kit/command';
import { createAgentBrowserWebProvider } from '../agent-browser-provider.ts';
import { createWebHostStub } from '../toolbox.fixtures.ts';
import {
  agentBrowserJsonResult,
  managedAgentBrowserCliArgs,
  mkdtempForTestSync,
  ownedProcessRecordStore,
} from './test-utils.ts';

bindTestCommandHost();

const { processRecordScanMock } = vi.hoisted(() => ({
  processRecordScanMock: vi.fn(async () => ({ count: 0, pids: [], processes: [] })),
}));

vi.mock('../agent-browser-process-record.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../agent-browser-process-record.ts')>()),
  recordManagedAgentBrowserProcesses: processRecordScanMock,
  managedWebBrowserProcessRecordIsLive: vi.fn(async () => false),
}));

const mockProcessRecordScan = vi.mocked(processRecordScanMock);

beforeEach(() => {
  mockProcessRecordScan.mockReset();
  mockProcessRecordScan.mockResolvedValue({ count: 0, pids: [], processes: [] });
});

type Gate = { passed: Promise<void>; open(): void };

function createGate(): Gate {
  let open!: () => void;
  const passed = new Promise<void>((resolve) => (open = resolve));
  return { passed, open };
}

const succeedingBackend: CommandExecutorOverride = async () =>
  agentBrowserJsonResult({ success: true, data: {} });

/** Two sessions of one daemon over one record store; the daemon has published only `published`. */
function createTwoSessionDaemon() {
  const stateDir = mkdtempForTestSync('agent-device-web-fleet-');
  installFakeManagedAgentBrowser(stateDir);
  const store = ownedProcessRecordStore();
  let published = ['session-a'];
  const providerOf = (session: string) =>
    createAgentBrowserWebProvider({
      toolbox: createWebHostStub({ stateDir, ownedProcessRecords: store }).toolbox,
      session,
      stateDir,
      openWebSessionNames: () => published,
      ownedProcessRecords: store,
    });
  return {
    store,
    a: providerOf('session-a'),
    b: providerOf('session-b'),
    setPublished: (names: string[]) => {
      published = names;
    },
  };
}

test.each(['a', 'b'] as const)(
  'session %s closing while b opens keeps the fleet record',
  async (closing) => {
    const daemon = createTwoSessionDaemon();
    const openStarted = createGate();
    const openReleased = createGate();
    const gatedOpenBackend: CommandExecutorOverride = async (_command, args) => {
      if (managedAgentBrowserCliArgs(args)[0] === 'open') {
        openStarted.open();
        await openReleased.passed;
      }
      return agentBrowserJsonResult({ success: true, data: {} });
    };

    await withCommandExecutorOverride(gatedOpenBackend, async () => {
      const opening = daemon.b.open('about:blank');
      await openStarted.passed;
      daemon.setPublished([]);
      try {
        await daemon[closing].close();
        assert.equal(vi.mocked(daemon.store.clear).mock.calls.length, 0);
      } finally {
        openReleased.open();
      }
      await opening;
    });
    assert.equal(vi.mocked(daemon.store.clear).mock.calls.length, 0);

    daemon.setPublished([]);
    await withCommandExecutorOverride(succeedingBackend, async () => {
      await daemon.b.close();
    });
    assert.deepEqual(vi.mocked(daemon.store.clear).mock.calls, [[{ kind: 'daemon' }]]);
  },
);

test('a close that ends after another session launched but before the daemon published it keeps the fleet record', async () => {
  const daemon = createTwoSessionDaemon();

  await withCommandExecutorOverride(succeedingBackend, async () => {
    await daemon.b.open('about:blank');
    await daemon.a.close();
  });
  assert.equal(vi.mocked(daemon.store.clear).mock.calls.length, 0);

  daemon.setPublished([]);
  await withCommandExecutorOverride(succeedingBackend, async () => {
    await daemon.b.close();
  });
  assert.deepEqual(vi.mocked(daemon.store.clear).mock.calls, [[{ kind: 'daemon' }]]);
});

test('a record update waits for the update in progress to finish', async () => {
  const daemon = createTwoSessionDaemon();
  const firstScanStarted = createGate();
  const firstScanReleased = createGate();
  mockProcessRecordScan.mockImplementationOnce(async () => {
    firstScanStarted.open();
    await firstScanReleased.passed;
    return { count: 0, pids: [], processes: [] };
  });
  const closeRan = createGate();
  const backend: CommandExecutorOverride = async (_command, args) => {
    if (managedAgentBrowserCliArgs(args)[0] === 'close') closeRan.open();
    return agentBrowserJsonResult({ success: true, data: {} });
  };

  await withCommandExecutorOverride(backend, async () => {
    const opening = daemon.b.open('about:blank');
    await firstScanStarted.passed;
    const closing = daemon.a.close();
    await closeRan.passed;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(mockProcessRecordScan.mock.calls.length, 1);
    firstScanReleased.open();
    await Promise.all([opening, closing]);
  });
  assert.equal(mockProcessRecordScan.mock.calls.length, 2);
});

test.each([
  { success: false, error: 'close refused' },
  {
    success: true,
    data: { confirmation_required: true, confirmation_id: 'close-1', action: 'close' },
  },
])('an incomplete close keeps ownership until the browser closes (%j)', async (reply) => {
  const daemon = createTwoSessionDaemon();
  await withCommandExecutorOverride(succeedingBackend, () => daemon.b.open('about:blank'));
  await withCommandExecutorOverride(
    async () => agentBrowserJsonResult(reply),
    async () => {
      await expect(daemon.b.close()).rejects.toMatchObject(
        reply.success
          ? {
              code: 'COMMAND_FAILED',
              details: {
                confirmationRequired: true,
                hint: expect.stringContaining('agent-device help web'),
              },
            }
          : { message: 'close refused' },
      );
    },
  );
  daemon.setPublished([]);
  const completedClose: CommandExecutorOverride = async () =>
    agentBrowserJsonResult({ success: true, data: { closed: true } });
  await withCommandExecutorOverride(completedClose, () => daemon.a.close());
  assert.equal(vi.mocked(daemon.store.clear).mock.calls.length, 0);
  await withCommandExecutorOverride(completedClose, () => daemon.b.close());
  assert.deepEqual(vi.mocked(daemon.store.clear).mock.calls, [[{ kind: 'daemon' }]]);
});
