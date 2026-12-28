import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { withCapturedStdoutAsync } from '@agent-device/test-kit';
import * as hostFiles from '@agent-device/host-kit/file';
import { AppError } from '@agent-device/kernel/errors';
import {
  claimRemoteConnectionState,
  readRemoteConnectionState,
} from '@agent-device/remote/remote-connection-state';
import {
  connectionWorkspace,
  createTestClient,
  seedConnectionState,
} from '../../__tests__/remote-connection.fixtures.ts';
import { assertRecordChangedReachesCaller } from '../../__tests__/record-changed.fixtures.ts';
import { runCliCapture } from '../../__tests__/cli-capture.ts';
import { disconnectCommand } from '../../__tests__/test-utils/host-bound-commands.ts';

function seedReleasableConnection(prefix: string, session: string) {
  const workspace = connectionWorkspace(prefix);
  fs.writeFileSync(workspace.remoteConfigPath, '{}');
  seedConnectionState({
    stateDir: workspace.stateDir,
    state: {
      session,
      remoteConfigPath: workspace.remoteConfigPath,
      tenant: 'acme',
      runId: 'run-123',
      leaseId: 'lease-1',
      leaseBackend: 'android-instance',
      daemon: { baseUrl: 'https://daemon.example' },
    },
  });
  return workspace;
}

test('disconnect names a lease whose release failed in text and JSON output', async () => {
  const { tempRoot, stateDir } = seedReleasableConnection(
    'agent-device-disconnect-release-failed-',
    'adc-release-failed',
  );
  const client = createTestClient({
    closeSession: async () => ({
      session: 'adc-release-failed',
      identifiers: { session: 'adc-release-failed' },
    }),
    release: async () => {
      throw new Error('connect ECONNREFUSED');
    },
  });
  const flags = { help: false, version: false, stateDir, session: 'adc-release-failed' };

  const text = await withCapturedStdoutAsync(async () => {
    await disconnectCommand({ positionals: [], flags: { ...flags, json: false }, client });
  });

  assert.match(text, /Disconnected remote session "adc-release-failed"\./);
  assert.match(
    text,
    /Could not release lease lease-1 \(tenant acme, run run-123\) at https:\/\/daemon\.example: connect ECONNREFUSED\./,
  );
  assert.equal(readRemoteConnectionState({ stateDir, session: 'adc-release-failed' }), null);
  fs.rmSync(tempRoot, { recursive: true, force: true });

  const second = seedReleasableConnection(
    'agent-device-disconnect-release-failed-json-',
    'adc-release-failed',
  );
  const json = await withCapturedStdoutAsync(async () => {
    await disconnectCommand({
      positionals: [],
      flags: { ...flags, stateDir: second.stateDir, json: true },
      client,
    });
  });
  const payload = JSON.parse(json).data;
  assert.equal(payload.released, false);
  assert.equal(payload.leaseId, 'lease-1');
  assert.equal(payload.releaseError, 'connect ECONNREFUSED');
  fs.rmSync(second.tempRoot, { recursive: true, force: true });
});

test('disconnect removes a generated profile once no session record uses it', async () => {
  const { tempRoot, stateDir } = connectionWorkspace('agent-device-disconnect-generated-');
  const generatedPath = path.join(
    stateDir,
    'remote-connections',
    'generated',
    'limrun-shared.json',
  );
  fs.mkdirSync(path.dirname(generatedPath), { recursive: true });
  fs.writeFileSync(generatedPath, '{}');
  for (const session of ['generated-a', 'generated-b']) {
    seedConnectionState({
      stateDir,
      state: { session, remoteConfigPath: generatedPath, tenant: 'acme', runId: 'run-123' },
    });
  }
  const disconnect = async (session: string) =>
    await withCapturedStdoutAsync(async () => {
      await disconnectCommand({
        positionals: [],
        flags: { json: true, help: false, version: false, stateDir, session },
        client: createTestClient({}),
      });
    });

  await disconnect('generated-a');
  assert.equal(fs.existsSync(generatedPath), true, 'another session still uses the profile');

  await disconnect('generated-b');
  assert.equal(fs.existsSync(generatedPath), false);
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

test('disconnect keeps a generated profile when the lease release failed', async () => {
  const { tempRoot, stateDir } = connectionWorkspace('agent-device-disconnect-generated-kept-');
  const generatedPath = path.join(stateDir, 'remote-connections', 'generated', 'limrun-kept.json');
  fs.mkdirSync(path.dirname(generatedPath), { recursive: true });
  fs.writeFileSync(generatedPath, '{}');
  seedConnectionState({
    stateDir,
    state: {
      session: 'generated-kept',
      remoteConfigPath: generatedPath,
      tenant: 'acme',
      runId: 'run-123',
      leaseId: 'lease-1',
      leaseBackend: 'android-instance',
    },
  });

  const output = await withCapturedStdoutAsync(async () => {
    await disconnectCommand({
      positionals: [],
      flags: { json: true, help: false, version: false, stateDir, session: 'generated-kept' },
      client: createTestClient({
        release: async () => {
          throw new Error('connect ECONNREFUSED');
        },
      }),
    });
  });

  assert.equal(JSON.parse(output).data.releaseError, 'connect ECONNREFUSED');
  assert.equal(fs.existsSync(generatedPath), true, 'a retry of the release needs the profile');
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

test('disconnect treats an already-inactive lease as released without a failure notice', async () => {
  const { tempRoot, stateDir } = seedReleasableConnection(
    'agent-device-disconnect-release-inactive-',
    'adc-release-inactive',
  );

  const text = await withCapturedStdoutAsync(async () => {
    await disconnectCommand({
      positionals: [],
      flags: {
        json: false,
        help: false,
        version: false,
        stateDir,
        session: 'adc-release-inactive',
      },
      client: createTestClient({
        closeSession: async () => ({
          session: 'adc-release-inactive',
          identifiers: { session: 'adc-release-inactive' },
        }),
        release: async () => {
          throw new AppError('UNAUTHORIZED', 'lease expired', { reason: 'LEASE_EXPIRED' });
        },
      }),
    });
  });

  assert.equal(text.trim(), 'Disconnected remote session "adc-release-inactive".');
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

test('disconnect refuses a record it cannot remove before it closes the session or releases the lease', async () => {
  const { tempRoot, stateDir } = seedReleasableConnection(
    'agent-device-disconnect-occupied-session-path-',
    'Demo',
  );
  const recordsDir = path.join(stateDir, 'remote-connections');
  const [hashedName] = fs.readdirSync(recordsDir).filter((name) => name.startsWith('~'));
  assert.ok(hashedName, 'the new build saves Demo at its hashed path');
  const hashedPath = path.join(recordsDir, hashedName);
  // An older build connected Demo under a run of its own and saved it at the name it wrote.
  const legacyPath = path.join(recordsDir, 'Demo.json');
  const legacy = JSON.parse(fs.readFileSync(hashedPath, 'utf8'));
  fs.writeFileSync(
    legacyPath,
    JSON.stringify({ ...legacy, runId: 'run-legacy', leaseId: 'lease-legacy' }),
  );
  let closed = 0;
  let released = 0;

  await assert.rejects(
    disconnectCommand({
      positionals: [],
      flags: { json: true, help: false, version: false, stateDir, session: 'Demo' },
      client: createTestClient({
        closeSession: async () => {
          closed += 1;
          return { session: 'Demo', identifiers: { session: 'Demo' } };
        },
        release: async () => {
          released += 1;
          return { released: true };
        },
      }),
    }),
    (error: unknown) =>
      error instanceof AppError && error.details?.reason === 'connection_session_mismatch',
  );

  assert.equal(closed, 0);
  assert.equal(released, 0);
  assert.equal(JSON.parse(fs.readFileSync(hashedPath, 'utf8')).leaseId, 'lease-1');
  assert.equal(JSON.parse(fs.readFileSync(legacyPath, 'utf8')).leaseId, 'lease-legacy');
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

test('an unnamed disconnect removes an invalid default record and disconnects the active session', async () => {
  const { tempRoot, stateDir, remoteConfigPath } = connectionWorkspace(
    'agent-device-disconnect-invalid-default-',
  );
  fs.writeFileSync(remoteConfigPath, '{}');
  seedConnectionState({
    stateDir,
    state: {
      session: 'demo',
      remoteConfigPath,
      tenant: 'acme',
      runId: 'run-demo',
      runtime: { platform: 'android', metroPort: 8081 },
    },
  });
  const recordsDir = path.join(stateDir, 'remote-connections');
  const defaultPath = path.join(recordsDir, 'default.json');
  const demoPath = path.join(recordsDir, 'demo.json');
  const activePath = path.join(recordsDir, '.active-session.json');
  const valid = JSON.parse(fs.readFileSync(demoPath, 'utf8'));
  fs.writeFileSync(defaultPath, JSON.stringify({ ...valid, session: 'default', updatedAt: null }));
  const closed: string[] = [];

  const text = await withCapturedStdoutAsync(async () => {
    await disconnectCommand({
      positionals: [],
      flags: { json: false, help: false, version: false, stateDir },
      client: createTestClient({
        closeSession: async (request) => {
          closed.push(request?.session ?? '');
          return { session: 'demo', identifiers: { session: 'demo' } };
        },
      }),
    });
  });

  assert.equal(text.trim(), 'Disconnected remote session "demo".');
  assert.deepEqual(closed, ['demo']);
  assert.equal(fs.existsSync(defaultPath), false);
  assert.equal(fs.existsSync(demoPath), false);
  assert.equal(fs.existsSync(activePath), false);
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

test.each([
  {
    name: 'its own file',
    session: 'demo',
    fileName: 'demo.json',
    record: { session: 'demo', version: 1, runId: 'run-demo', updatedAt: null },
  },
  // An older build saved Demo at the name it wrote, and the record holds only its session.
  {
    name: 'its older pointer-shaped file',
    session: 'Demo',
    fileName: 'Demo.json',
    record: { session: 'Demo' },
  },
])(
  'disconnect removes a record at $name that names its session but fails validation',
  async ({ session, fileName, record }) => {
    const { tempRoot, stateDir } = connectionWorkspace('agent-device-disconnect-invalid-record-');
    const recordsDir = path.join(stateDir, 'remote-connections');
    fs.mkdirSync(recordsDir, { recursive: true });
    fs.writeFileSync(path.join(recordsDir, fileName), JSON.stringify(record));
    fs.writeFileSync(path.join(recordsDir, '.active-session.json'), JSON.stringify({ session }));

    const text = await withCapturedStdoutAsync(async () => {
      await disconnectCommand({
        positionals: [],
        flags: { json: false, help: false, version: false, stateDir, session },
        client: createTestClient(),
      });
    });

    assert.equal(text.trim(), `No remote connection for "${session}".`);
    assert.deepEqual(fs.readdirSync(recordsDir), []);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  },
);

// `--session=` names the empty session. Read as an omitted session, it followed the active-session
// pointer and removed the connection the pointer named for another session.
test('disconnect --session= with no empty-session record keeps the record the pointer names', async () => {
  const { tempRoot, stateDir, remoteConfigPath } = connectionWorkspace(
    'agent-device-connection-empty-session-',
  );
  fs.writeFileSync(remoteConfigPath, '{}');
  seedConnectionState({
    stateDir,
    state: { session: 'Demo', remoteConfigPath, tenant: 'acme', runId: 'run-Demo' },
  });

  const stdout = await withCapturedStdoutAsync(async () => {
    // Every call this client answers throws: the command may not reach the daemon.
    await disconnectCommand({
      positionals: [],
      flags: { json: true, help: false, version: false, stateDir, session: '' },
      client: createTestClient(),
    });
  });

  const payload = JSON.parse(stdout).data;
  assert.equal(payload.connected, false);
  assert.equal(payload.session, '');
  assert.equal(readRemoteConnectionState({ stateDir, session: 'Demo' })?.runId, 'run-Demo');
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

test('disconnect refuses a stale direct claim before contacting the daemon', async () => {
  const session = 'demo';
  const { stateDir, remoteConfigPath } = seedReleasableConnection('disconnect-stale-', session);
  const location = { stateDir, session };
  const claimedConnection = claimRemoteConnectionState(location);
  assert.ok(claimedConnection);
  seedConnectionState({
    stateDir,
    state: {
      session,
      remoteConfigPath,
      tenant: 'acme',
      runId: 'replacement',
      leaseId: 'replacement-lease',
    },
  });
  const closeSession = vi.fn();
  const release = vi.fn();

  await assert.rejects(
    () =>
      disconnectCommand({
        positionals: [],
        flags: { json: false, help: false, version: false, stateDir, session },
        claimedConnection,
        client: createTestClient({ closeSession, release }),
      }),
    (error: AppError) => {
      assertRecordChangedReachesCaller(error, stateDir);
      return true;
    },
  );
  assert.equal(closeSession.mock.calls.length, 0);
  assert.equal(release.mock.calls.length, 0);
  assert.equal(readRemoteConnectionState(location)?.leaseId, 'replacement-lease');
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'disconnect with no saved record succeeds in a read-only records directory',
  async () => {
    const { stateDir, tempRoot } = connectionWorkspace('disconnect-read-only-');
    const recordsDir = path.join(stateDir, 'remote-connections');
    fs.mkdirSync(recordsDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(recordsDir, 0o500);
    try {
      const result = await runCliCapture([
        'disconnect',
        '--state-dir',
        stateDir,
        '--session',
        'absent',
        '--json',
      ]);
      assert.equal(result.code, null, result.stdout);
      assert.equal(JSON.parse(result.stdout).data.connected, false);
      assert.deepEqual(fs.readdirSync(recordsDir), []);
    } finally {
      fs.chmodSync(recordsDir, 0o700);
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);

test('the legacy pointer migration hint names the session to disconnect after renaming', async () => {
  const session = '.active-session';
  const { stateDir, remoteConfigPath } = connectionWorkspace('disconnect-pointer-recovery-');
  fs.writeFileSync(remoteConfigPath, '{}');
  seedConnectionState({
    stateDir,
    state: { session, remoteConfigPath, tenant: 'acme', runId: 'run' },
  });
  const recordsDir = path.join(stateDir, 'remote-connections');
  const active = path.join(recordsDir, '.active-session.json');
  const saved = fs.readdirSync(recordsDir).find((file) => file.startsWith('~'));
  assert.ok(saved);
  fs.renameSync(path.join(recordsDir, saved), active);
  const args = ['disconnect', '--state-dir', stateDir, '--json'];
  const link = vi.spyOn(fs, 'linkSync').mockImplementation(() => {
    throw Object.assign(new Error('hard links unsupported'), {
      code: 'ENOTSUP',
      syscall: 'link',
    });
  });
  const refused = await runCliCapture(args).finally(() => link.mockRestore());
  const error = JSON.parse(refused.stdout).error;
  assert.equal(error.details.reason, 'connection_record_migration_unsupported');
  const flag = error.hint?.match(/--session='([^']+)'/)?.[1];
  assert.equal(flag, session);
  fs.renameSync(error.details.recordPath, error.details.targetPath);
  const retry = await runCliCapture([...args, `--session=${flag}`]);

  assert.equal(retry.code, null, retry.stdout);
  assert.equal(JSON.parse(retry.stdout).data.session, session);
  assert.equal(fs.existsSync(error.details.targetPath), false);
});

test('disconnect removes the claimed record when its profile redirects the daemon root', async () => {
  const { stateDir, tempRoot, remoteConfigPath } = connectionWorkspace('disconnect-redirect-');
  const session = 'demo';
  const redirected = path.join(tempRoot, 'redirected');
  fs.writeFileSync(remoteConfigPath, JSON.stringify({ stateDir: redirected }));
  seedConnectionState({
    stateDir,
    state: { session, remoteConfigPath, tenant: 'acme', runId: 'original' },
  });
  seedConnectionState({
    stateDir: redirected,
    state: { session, remoteConfigPath, tenant: 'acme', runId: 'other-record' },
  });
  const result = await runCliCapture(['disconnect', '--session', session, '--json'], {
    env: { AGENT_DEVICE_STATE_DIR: stateDir },
  });

  assert.equal(result.code, null, result.stdout);
  assert.equal(readRemoteConnectionState({ stateDir, session }), null);
  assert.equal(readRemoteConnectionState({ stateDir: redirected, session })?.runId, 'other-record');
});

test('disconnect names a lease whose release failed even when the unlock fails', async () => {
  const { stateDir } = seedReleasableConnection('agent-device-disconnect-unlock-failed-', 'adc');
  const acquire = hostFiles.acquireProcessLock;
  const spy = vi.spyOn(hostFiles, 'acquireProcessLock').mockImplementation(async (options) => {
    const release = await acquire(options);
    return async () => {
      await release();
      throw new Error('unlock failed');
    };
  });
  const client = createTestClient({
    closeSession: async () => ({ session: 'adc', identifiers: { session: 'adc' } }),
    release: async () => {
      throw new Error('connect ECONNREFUSED');
    },
  });
  try {
    const text = await withCapturedStdoutAsync(async () => {
      const flags = { help: false, version: false, json: false, stateDir, session: 'adc' };
      await assert.rejects(disconnectCommand({ positionals: [], flags, client }), /unlock failed/);
    });
    assert.match(text, /Could not release lease lease-1/);
  } finally {
    spy.mockRestore();
  }
});
