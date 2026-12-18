import { expect, test } from 'vitest';
import { bindAndroidAdbHostStub } from './adb-host.fixtures.ts';
import {
  createAndroidPortReverseManager,
  createExecAndroidPortReverseProvider,
} from './adb-port-reverse.ts';
import type { AndroidAdbExecutorResult, AndroidPortReverseProvider } from './adb-transport.ts';

const ok = (stdout = ''): AndroidAdbExecutorResult => ({ exitCode: 0, stdout, stderr: '' });

test('the manager enforces per-owner mapping ownership and dedupes identical ensures', async () => {
  bindAndroidAdbHostStub();
  const calls: (readonly string[])[] = [];
  const manager = createAndroidPortReverseManager(async (args) => {
    calls.push(args);
    return ok();
  });

  await manager.ensure({ local: 'tcp:8081', remote: 'tcp:8081', ownerId: 'a' });
  // Same owner, same remote: no second adb call.
  await manager.ensure({ local: 'tcp:8081', remote: 'tcp:8081', ownerId: 'a' });
  expect(calls).toEqual([['reverse', 'tcp:8081', 'tcp:8081']]);

  await expect(
    manager.ensure({ local: 'tcp:8081', remote: 'tcp:9090', ownerId: 'b' }),
  ).rejects.toThrow(/already owned by a/);

  await manager.removeAllOwned('a');
  expect(calls.at(-1)).toEqual(['reverse', '--remove', 'tcp:8081']);
});

test('cleanup skips mappings added while an earlier removal is in flight', async () => {
  const removed: string[] = [];
  const pending = Promise.withResolvers<void>();
  const reverse = createExecAndroidPortReverseProvider(async (args) => {
    if (args[1] === '--remove') {
      removed.push(args[2]!);
      await pending.promise;
    }
    return ok();
  });
  await reverse.ensure({ local: 'tcp:8081', remote: 'tcp:8081', ownerId: 'metro' });
  const cleanup = reverse.removeAllOwned('metro');
  await reverse.ensure({ local: 'tcp:8082', remote: 'tcp:8082', ownerId: 'metro' });
  pending.resolve();
  await cleanup;
  expect(removed).toEqual(['tcp:8081']);
  await reverse.removeAllOwned('metro');
  expect(removed).toEqual(['tcp:8081', 'tcp:8082']);
});

test('remove tolerates an already-missing listener but rethrows real failures', async () => {
  bindAndroidAdbHostStub();
  let result: AndroidAdbExecutorResult = {
    exitCode: 1,
    stdout: '',
    stderr: 'listener tcp:8081 not found',
  };
  const manager = createAndroidPortReverseManager(async () => result);

  await expect(manager.remove('tcp:8081')).resolves.toBeUndefined();

  result = { exitCode: 1, stdout: '', stderr: 'error: device offline' };
  await expect(manager.remove('tcp:8081')).rejects.toThrow(/Failed to remove Android port reverse/);
});

test('list parses adb reverse --list output and attributes owners', async () => {
  bindAndroidAdbHostStub();
  const manager = createAndroidPortReverseManager(async (args) =>
    args[1] === '--list'
      ? ok('HOST-1 tcp:8081 tcp:8081\nHOST-1 localabstract:sock tcp:9090\n')
      : ok(),
  );
  await manager.ensure({ local: 'tcp:8081', remote: 'tcp:8081', ownerId: 'session-a' });

  expect(await manager.list?.()).toEqual([
    { local: 'tcp:8081', remote: 'tcp:8081', ownerId: 'session-a' },
    { local: 'localabstract:sock', remote: 'tcp:9090', ownerId: undefined },
  ]);
});

test('a provider-owned reverse implementation is reused as-is when already managed', async () => {
  bindAndroidAdbHostStub();
  const reverse: AndroidPortReverseProvider = {
    ensure: async () => {},
    remove: async () => {},
    removeAllOwned: async () => {},
  };
  const first = createAndroidPortReverseManager({ exec: async () => ok(), reverse });
  const second = createAndroidPortReverseManager({ exec: async () => ok(), reverse: first });
  expect(second).toBe(first);
});

test('no-rebind refuses a device mapping another client owns with a typed reason', async () => {
  bindAndroidAdbHostStub();
  const calls: (readonly string[])[] = [];
  const manager = createAndroidPortReverseManager(
    async (args) => {
      calls.push(args);
      if (args.includes('--no-rebind')) {
        return { exitCode: 1, stdout: '', stderr: 'adb: error: cannot rebind existing socket' };
      }
      return ok(args[1] === '--list' ? 'owner-host tcp:8081 tcp:8081\n' : '');
    },
    { noRebind: true },
  );

  await expect(
    manager.ensure({ local: 'tcp:8081', remote: 'tcp:8081', ownerId: 'metro' }),
  ).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: {
      reason: 'android_port_reverse_rebind_refused',
      existing: { local: 'tcp:8081', remote: 'tcp:8081' },
    },
  });
  await manager.removeAllOwned('metro');

  expect(calls).toEqual([
    ['reverse', '--no-rebind', 'tcp:8081', 'tcp:8081'],
    ['reverse', '--list'],
  ]);
});

test('no-rebind does not re-point a mapping the same provider created', async () => {
  bindAndroidAdbHostStub();
  const calls: (readonly string[])[] = [];
  const device = new Map<string, string>();
  const manager = createAndroidPortReverseManager(
    async (args) => {
      calls.push(args);
      if (args[1] === '--list') {
        return ok([...device].map(([local, remote]) => `host-1 ${local} ${remote}\n`).join(''));
      }
      const [local, remote] = args.slice(-2) as [string, string];
      if (args.includes('--no-rebind') && device.has(local)) {
        return { exitCode: 1, stdout: '', stderr: 'adb: error: cannot rebind existing socket' };
      }
      device.set(local, remote);
      return ok();
    },
    { noRebind: true },
  );

  await manager.ensure({ local: 'tcp:8081', remote: 'tcp:8081', ownerId: 'metro' });
  await expect(
    manager.ensure({ local: 'tcp:8081', remote: 'tcp:9090', ownerId: 'metro' }),
  ).rejects.toMatchObject({
    details: {
      reason: 'android_port_reverse_rebind_refused',
      existing: { local: 'tcp:8081', remote: 'tcp:8081', ownerId: 'metro' },
    },
  });

  expect(device.get('tcp:8081')).toBe('tcp:8081');
  expect(calls.filter((args) => args[1] !== '--list')).toEqual([
    ['reverse', '--no-rebind', 'tcp:8081', 'tcp:8081'],
    ['reverse', '--no-rebind', 'tcp:8081', 'tcp:9090'],
  ]);
});

test('concurrent ensures of one endpoint reach the device once', async () => {
  bindAndroidAdbHostStub();
  const binds: (readonly string[])[] = [];
  const device = new Set<string>();
  const manager = createAndroidPortReverseManager(
    async (args) => {
      if (args[1] === '--list')
        return ok([...device].map((local) => `host-1 ${local} ${local}\n`).join(''));
      binds.push(args);
      const local = args.at(-2) as string;
      if (device.has(local)) {
        return { exitCode: 1, stdout: '', stderr: 'adb: error: cannot rebind existing socket' };
      }
      device.add(local);
      await new Promise((resolve) => setTimeout(resolve, 5));
      return ok();
    },
    { noRebind: true },
  );
  const mapping = { local: 'tcp:8081', remote: 'tcp:8081', ownerId: 'metro' } as const;

  await Promise.all([manager.ensure(mapping), manager.ensure(mapping)]);

  expect(binds).toEqual([['reverse', '--no-rebind', 'tcp:8081', 'tcp:8081']]);
});

test('no-rebind reports an adb failure when the device lists no mapping for the endpoint', async () => {
  bindAndroidAdbHostStub();
  const manager = createAndroidPortReverseManager(
    async (args) =>
      args.includes('--no-rebind')
        ? { exitCode: 1, stdout: '', stderr: 'error: device offline' }
        : ok(),
    { noRebind: true },
  );

  const failure = await manager
    .ensure({ local: 'tcp:8081', remote: 'tcp:8081', ownerId: 'metro' })
    .then(
      () => undefined,
      (error: unknown) => error,
    );

  expect(failure).toMatchObject({
    code: 'COMMAND_FAILED',
    details: { adbFailure: 'device_offline' },
  });
  expect(failure).not.toMatchObject({ details: { reason: 'android_port_reverse_rebind_refused' } });
});

test.each([
  ['other', 'tcp:8085'],
  ['localhost-url', 'tcp:9090'],
] as const)('Metro cannot borrow %s mapped to %s', async (ownerId, remote) => {
  bindAndroidAdbHostStub();
  const manager = createAndroidPortReverseManager(async () => ok(`host tcp:8085 ${remote}`));
  await manager.ensure({ ownerId, local: 'tcp:8085', remote });
  await expect(
    manager.acquire({ local: 'tcp:8085', remote: 'tcp:8085', ownerId: 'metro:test' }),
  ).rejects.toMatchObject({ code: 'COMMAND_FAILED' });
});

test.each(['borrowed', 'replaced', 'owned'])(
  'session release rechecks the %s Android endpoint',
  async (kind) => {
    bindAndroidAdbHostStub();
    const calls: string[] = [];
    const manager = createAndroidPortReverseManager(async (args) => {
      calls.push(args.join(' '));
      if (args.includes('--no-rebind') && kind === 'borrowed')
        return { exitCode: 1, stdout: '', stderr: 'cannot rebind' };
      return ok('host tcp:8085 ' + (kind === 'replaced' ? 'tcp:9090' : 'tcp:8085'));
    });
    const release = await manager.acquire({
      local: 'tcp:8085',
      remote: 'tcp:8085',
      ownerId: 'metro:test',
    });
    await release();
    await release();
    expect(calls.filter((call) => call === 'reverse --remove tcp:8085')).toHaveLength(
      kind === 'owned' ? 1 : 0,
    );
  },
);

test('a failed ownership check leaves the reverse available for a later release', async () => {
  bindAndroidAdbHostStub();
  const calls: string[] = [];
  let offline = true;
  const manager = createAndroidPortReverseManager(async (args) => {
    calls.push(args.join(' '));
    if (args.includes('--list') && offline) throw new Error('device offline');
    return ok('host tcp:8085 tcp:8085');
  });
  const release = await manager.acquire({
    local: 'tcp:8085',
    remote: 'tcp:8085',
    ownerId: 'metro:test',
  });
  await expect(release()).rejects.toThrow('device offline');
  offline = false;
  await release();
  await release();
  expect(calls).toEqual([
    'reverse --no-rebind tcp:8085 tcp:8085',
    'reverse --list',
    'reverse --list',
    'reverse --remove tcp:8085',
  ]);
});
