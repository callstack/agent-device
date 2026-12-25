import type { Server } from 'node:net';
import { afterEach, expect, test, vi } from 'vitest';
import type { AndroidObservationHost } from '@agent-device/contracts/android-observation';
import { withAndroidAdbProvider } from './adb-executor.ts';
import { createAndroidObservationAdapter } from './observation.ts';
import { captureAndroidUiHierarchy } from './snapshot.ts';
import {
  closeAndroidAdbRoute,
  getLiveAndroidSnapshotHelperSession,
  markAndroidSnapshotHelperSessionDead,
  resetAndroidSnapshotHelperSessions,
} from './snapshot-helper-session-lifecycle.ts';
import {
  getAndroidSnapshotHelperSessionDeviceKey,
  isAndroidHelperAdmissionRevoked,
} from './snapshot-helper-retirement.ts';
import { isAndroidSnapshotHelperSessionGenerationChanged } from './snapshot-helper-session-protocol.ts';
import { createPersistentSnapshotHelperProvider } from './__tests__/snapshot-helper-session.fixtures.ts';
import { ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT as artifact } from './__tests__/test-utils/android-snapshot-helper.ts';
import { ANDROID_EMULATOR } from './__tests__/test-utils/device-fixtures.ts';

afterEach(resetAndroidSnapshotHelperSessions);

function focusedWindow(pkg: string) {
  const activity = `ActivityRecord{abc u0 ${pkg}/.MainActivity t1}`;
  return `mCurrentFocus=Window{1 u0 ${pkg}/.MainActivity}\nmFocusedApp=${activity}\n  * ${activity}\n`;
}

function fixture(id: string, displays?: () => string) {
  const device = { ...ANDROID_EMULATOR, id };
  const requests: string[] = [];
  const servers: Server[] = [];
  const provider = createPersistentSnapshotHelperProvider({
    calls: [],
    spawnArgs: [],
    processes: [],
    servers,
    sessionRequests: requests,
    sessionCommands: ['focus', 'snapshot-immediate', ...(displays ? ['window-displays'] : [])],
    sessionCommand(command): Record<string, string> | undefined {
      if (command.startsWith('focus ')) return { windowType: '1', focusedPackage: 'com.example' };
      if (command.startsWith('window-displays ') && displays) return { payloadBase64: displays() };
      return undefined;
    },
  });
  const dumps: string[] = [];
  const host: AndroidObservationHost = {
    async runAdb(_device, args) {
      dumps.push(args.join(' '));
      const stdout = args.includes('displays') ? focusedWindow('com.host') : 'No focus marker';
      return { stdout, stderr: '', exitCode: 0 };
    },
    readSnapshotNodes: async () => [],
    openApp: async () => {},
  };
  const observer = createAndroidObservationAdapter(host);
  return {
    requests,
    dumps,
    servers,
    close: () => closeAndroidAdbRoute(provider.route!),
    session: () =>
      getLiveAndroidSnapshotHelperSession(getAndroidSnapshotHelperSessionDeviceKey(device)),
    foreground: (signal?: AbortSignal) => observer.readAppState(device, signal),
    focus: () => observer.readBlockingDialog(device),
    run: (check: () => Promise<void>) =>
      withAndroidAdbProvider(
        { ...provider, snapshotHelperArtifact: artifact },
        { serial: id },
        async () => {
          await captureAndroidUiHierarchy(device, {
            helperSessionScope: 'daemon-session',
            idleWait: 'none',
          });
          await check();
        },
      ),
  };
}

test('a late switch after focus gets a fresh display dump without spawning adb for it', async () => {
  let pkg = 'com.android.settings';
  const f = fixture('window-fresh', () => Buffer.from(focusedWindow(pkg)).toString('base64'));
  await f.run(async () => {
    await expect(f.focus()).resolves.toEqual({ status: 'clear', focusedPackage: 'com.example' });
    await expect(f.foreground()).resolves.toEqual({ package: pkg, activity: '.MainActivity' });
    pkg = 'com.example.launcher';
    await expect(f.foreground()).resolves.toMatchObject({ package: pkg });
    expect(f.dumps).toEqual(['shell dumpsys window windows']);
    expect(f.requests.map((request) => request.split(' ')[0])).toEqual([
      'snapshot-immediate',
      'focus',
      'window-displays',
      'window-displays',
    ]);
  });
});

test.each(['unsupported', 'malformed', 'unanswered'])(
  'the host still reads the display dump when the helper command is %s',
  async (mode) => {
    const response =
      mode === 'malformed' ? 'bad!' : Buffer.from('No display state').toString('base64');
    const f = fixture(`window-${mode}`, mode === 'unsupported' ? undefined : () => response);
    await f.run(async () => {
      await expect(f.foreground()).resolves.toMatchObject({ package: 'com.host' });
      expect(f.dumps).toEqual(['shell dumpsys window windows', 'shell dumpsys window displays']);
      expect(f.requests.filter((r) => r.startsWith('window-displays '))).toHaveLength(
        mode === 'unsupported' ? 0 : 1,
      );
    });
  },
);

test('a cancelled display read cannot start a second read over adb', async () => {
  const controller = new AbortController();
  const reason = new DOMException('Cancelled', 'AbortError');
  const f = fixture('window-cancel', () => {
    controller.abort(reason);
    return Buffer.from(focusedWindow('com.example')).toString('base64');
  });
  await f.run(async () => {
    f.servers[0]!.once('connection', (socket) => {
      socket.once('error', (error: NodeJS.ErrnoException) => expect(error.code).toBe('ECONNRESET'));
    });
    await expect(f.foreground(controller.signal)).rejects.toBe(reason);
    expect(f.dumps).toEqual(['shell dumpsys window windows']);
  });
});

test('a failed display read shares the observation budget with adb', async () => {
  let time = Date.now();
  const f = fixture('window-deadline', () => {
    time += 10_000;
    return 'bad!';
  });
  await f.run(async () => {
    const now = vi.spyOn(Date, 'now').mockImplementation(() => time);
    try {
      await expect(f.foreground()).resolves.toEqual({});
      expect(f.dumps).toEqual(['shell dumpsys window windows']);
    } finally {
      now.mockRestore();
    }
  });
});

test('a route closed during authentication receives no display command or adb retry', async () => {
  const f = fixture('window-closed', () =>
    Buffer.from(focusedWindow('com.other')).toString('base64'),
  );
  await f.run(async () => {
    let closed: Promise<void> | undefined;
    f.servers[0]!.once('connection', () => {
      closed = f.close();
    });
    try {
      await expect(f.foreground()).rejects.toSatisfy(isAndroidHelperAdmissionRevoked);
      expect(f.dumps).toEqual(['shell dumpsys window windows']);
      expect(f.requests.some((r) => r.startsWith('window-displays '))).toBe(false);
    } finally {
      await closed;
    }
  });
});

test('a session retired during authentication cannot redirect the display read', async () => {
  const f = fixture('window-retired', () =>
    Buffer.from(focusedWindow('com.other')).toString('base64'),
  );
  await f.run(async () => {
    const session = await f.session();
    expect(session).toBeDefined();
    f.servers[0]!.once('connection', () => markAndroidSnapshotHelperSessionDead(session!));
    await expect(f.foreground()).rejects.toSatisfy(isAndroidSnapshotHelperSessionGenerationChanged);
    expect(f.dumps).toEqual(['shell dumpsys window windows']);
    expect(f.requests.some((r) => r.startsWith('window-displays '))).toBe(false);
  });
});

test.each(['malformed', 'unanswered', 'answered'])(
  'a route closed after the display command cannot provide a reply or start adb (%s)',
  async (mode) => {
    let closed: Promise<void> | undefined;
    const f = fixture(`window-closed-${mode}`, () => {
      closed = f.close();
      if (mode === 'malformed') return 'bad!';
      return Buffer.from(
        mode === 'answered' ? focusedWindow('com.other') : 'No display state',
      ).toString('base64');
    });
    await f.run(async () => {
      try {
        await expect(f.foreground()).rejects.toSatisfy(isAndroidHelperAdmissionRevoked);
        expect(f.dumps).toEqual(['shell dumpsys window windows']);
        expect(f.requests.filter((r) => r.startsWith('window-displays '))).toHaveLength(1);
      } finally {
        await closed;
      }
    });
  },
);

test('a session retired during a display read cannot supply the foreground or retry', async () => {
  let retire: () => void;
  const f = fixture('window-replaced', () => {
    retire();
    return Buffer.from(focusedWindow('com.other')).toString('base64');
  });
  await f.run(async () => {
    const session = await f.session();
    expect(session).toBeDefined();
    retire = () => markAndroidSnapshotHelperSessionDead(session!);
    await expect(f.foreground()).rejects.toSatisfy(isAndroidSnapshotHelperSessionGenerationChanged);
    expect(f.dumps).toEqual(['shell dumpsys window windows']);
    expect(f.requests.filter((r) => r.startsWith('window-displays '))).toHaveLength(1);
  });
});

test.each([
  ['unknown format', 'mCurrentFocus=Window{1 u0 com.example/.MainActivity}'],
  ['different focused window', focusedWindow('com.example').replace('com.example', 'com.other')],
  [
    'new activity above the focused app',
    focusedWindow('com.example').replace(
      '  * ActivityRecord',
      '  * ActivityRecord{def u0 com.android.settings/.Settings t1}\n  * ActivityRecord',
    ),
  ],
])('the host verifies an uncertain display dump (%s)', async (mode, dump) => {
  const f = fixture(`window-${mode}`, () => Buffer.from(dump).toString('base64'));
  await f.run(async () => {
    await expect(f.foreground()).resolves.toMatchObject({ package: 'com.host' });
    expect(f.dumps).toEqual(['shell dumpsys window windows', 'shell dumpsys window displays']);
    expect(f.requests.filter((r) => r.startsWith('window-displays '))).toHaveLength(1);
  });
});
