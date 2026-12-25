import { expect, test, vi } from 'vitest';
import * as helperArtifact from './automation-helper-artifact.ts';
import { createAndroidObservationAdapter } from './observation.ts';
import { withAndroidObservationHelper } from './snapshot-capture.fixtures.ts';
import {
  getLiveAndroidSnapshotHelperSession,
  markAndroidSnapshotHelperSessionDead,
} from './snapshot-helper-session-lifecycle.ts';
import { getAndroidSnapshotHelperSessionDeviceKey } from './snapshot-helper-retirement.ts';
import { ANDROID_EMULATOR } from './__tests__/test-utils/device-fixtures.ts';

function focusedWindow(pkg: string) {
  const activity = `ActivityRecord{abc u0 ${pkg}/.MainActivity t1}`;
  return `mCurrentFocus=Window{1 u0 ${pkg}/.MainActivity}\nmFocusedApp=${activity}\n  * ${activity}\n`;
}

function payload(text: string) {
  return { payloadBase64: Buffer.from(text).toString('base64') };
}

function fixture(
  id: string,
  displays?: 'stall' | (() => Record<string, string>),
  afterWindows?: () => void,
) {
  const device = { ...ANDROID_EMULATOR, id };
  const dumps: string[] = [];
  let displayTimeoutMs: number | undefined;
  const observer = createAndroidObservationAdapter({
    async runAdb(_device, args, options) {
      if (args.includes('displays')) displayTimeoutMs = options?.timeoutMs;
      dumps.push(args.join(' '));
      if (args.includes('windows')) afterWindows?.();
      const stdout = args.includes('displays') ? focusedWindow('com.host') : 'No focus marker';
      return { stdout, stderr: '', exitCode: 0 };
    },
    readSnapshotNodes: async () => [],
    openApp: async () => {},
  });
  return {
    dumps,
    displayTimeoutMs: () => displayTimeoutMs,
    foreground: (signal?: AbortSignal) => observer.readAppState(device, signal),
    focus: () => observer.readBlockingDialog(device),
    session: () =>
      getLiveAndroidSnapshotHelperSession(getAndroidSnapshotHelperSessionDeviceKey(device)),
    run: (check: Parameters<typeof withAndroidObservationHelper>[3]) =>
      withAndroidObservationHelper(device, 'com.example', displays, check),
  };
}

const hostReads = ['shell dumpsys window windows', 'shell dumpsys window displays'];

test('a late switch after focus gets a fresh display dump without spawning adb for it', async () => {
  let pkg = 'com.android.settings';
  const f = fixture('window-fresh', () => payload(focusedWindow(pkg)));
  await f.run(async (requests) => {
    await expect(f.focus()).resolves.toEqual({ status: 'clear', focusedPackage: 'com.example' });
    await expect(f.foreground()).resolves.toEqual({ package: pkg, activity: '.MainActivity' });
    pkg = 'com.example.launcher';
    await expect(f.foreground()).resolves.toMatchObject({ package: pkg });
    expect(f.dumps).toEqual(['shell dumpsys window windows']);
    expect(requests.map((request) => request.split(' ')[0])).toEqual([
      'snapshot-immediate',
      'focus',
      'window-displays',
      'window-displays',
    ]);
  });
});

test('a full window class matches the abbreviated activity name without another adb read', async () => {
  // Focus and top-activity lines from an API 35 helper's dumpsys window displays response.
  const fullName = `mCurrentFocus=Window{4ab804c u0 com.android.settings/com.android.settings.homepage.SettingsHomepageActivity}
mFocusedApp=ActivityRecord{5df7078 u0 com.android.settings/.homepage.SettingsHomepageActivity t347}
  * ActivityRecord{5df7078 u0 com.android.settings/.homepage.SettingsHomepageActivity t347}`;
  const f = fixture('window-qualified', () => payload(fullName));
  await f.run(async () => {
    await expect(f.foreground()).resolves.toEqual({
      package: 'com.android.settings',
      activity: 'com.android.settings.homepage.SettingsHomepageActivity',
    });
    expect(f.dumps).toEqual(['shell dumpsys window windows']);
  });
});

test.each(['unsupported', 'malformed', 'mismatched-id'])(
  'the host still reads the display dump when the helper command is %s',
  async (mode) => {
    const response: Record<string, string> =
      mode === 'malformed' ? { payloadBase64: 'bad!' } : { requestId: 'stale' };
    const f = fixture(`window-${mode}`, mode === 'unsupported' ? undefined : () => response);
    await f.run(async (requests) => {
      await expect(f.foreground()).resolves.toMatchObject({ package: 'com.host' });
      expect(f.dumps).toEqual(hostReads);
      expect(requests.filter((r) => r.startsWith('window-displays '))).toHaveLength(
        mode === 'unsupported' ? 0 : 1,
      );
      expect(requests.some((r) => r.startsWith('quit '))).toBe(false);
    });
  },
);

const refusal = { ok: 'false', errorType: 'java.io.IOException' };

test.each([
  ['unavailable', { windowDisplaysUnavailable: 'true' }],
  ['refused', refusal],
  ['empty', payload('')],
] as const)(
  'a display dump reported as %s leaves the session ready for the next command',
  async (mode, reply) => {
    const f = fixture(`window-${mode}`, () => reply);
    await f.run(async (requests) => {
      const session = await f.session();
      await expect(f.foreground()).resolves.toMatchObject({ package: 'com.host' });
      expect(await f.session()).toBe(session);
      await expect(f.focus()).resolves.toEqual({ status: 'clear', focusedPackage: 'com.example' });
      expect(f.dumps).toEqual(hostReads);
      expect(requests.map((request) => request.split(' ')[0])).toEqual([
        'snapshot-immediate',
        'window-displays',
        'focus',
      ]);
    });
  },
);

test('an expired display read cannot retire a session that just died', async () => {
  let expire: () => void;
  const f = fixture(
    'window-expired',
    () => payload(focusedWindow('com.old')),
    () => expire(),
  );
  await f.run(async () => {
    const session = await f.session();
    expect(session).toBeDefined();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      expire = () => {
        markAndroidSnapshotHelperSessionDead(session!);
        vi.setSystemTime(Date.now() + 10_000);
      };
      await expect(f.foreground()).resolves.toEqual({});
      expect(session?.state.kind).toBe('dead');
      expect(f.dumps).toEqual(['shell dumpsys window windows']);
    } finally {
      vi.useRealTimers();
    }
  });
});

test('a disconnect before authentication does not wait for a graceful quit', async () => {
  const f = fixture('window-unreached', () => payload(focusedWindow('com.old')));
  await f.run(async (requests, server) => {
    server.once('connection', (socket) => socket.destroy());
    await expect(f.foreground()).resolves.toMatchObject({ package: 'com.host' });
    expect(f.dumps).toEqual(hostReads);
    expect(requests.map((request) => request.split(' ')[0])).toEqual(['snapshot-immediate']);
  });
});

test('a display read cannot start if locating the helper consumes the observation budget', async () => {
  const f = fixture('window-admission', () => payload(focusedWindow('com.old')));
  await f.run(async (requests) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const plan = helperArtifact.planAndroidAutomationHelper;
    const admission = vi
      .spyOn(helperArtifact, 'planAndroidAutomationHelper')
      .mockImplementationOnce(async (...args) => {
        const result = await plan(...args);
        vi.setSystemTime(Date.now() + 10_000);
        return result;
      });
    try {
      await expect(f.foreground()).resolves.toEqual({});
      expect(admission).toHaveBeenCalledOnce();
      expect(requests.map((request) => request.split(' ')[0])).toEqual(['snapshot-immediate']);
      expect(f.dumps).toEqual(['shell dumpsys window windows']);
    } finally {
      admission.mockRestore();
      vi.useRealTimers();
    }
  });
});

test('a cancelled display read cannot start a second read over adb', async () => {
  const controller = new AbortController();
  const reason = new DOMException('Cancelled', 'AbortError');
  const f = fixture('window-cancel', () => {
    controller.abort(reason);
    return payload(focusedWindow('com.example'));
  });
  await f.run(async (_requests, server) => {
    server.once('connection', (socket) => {
      socket.once('error', (error: NodeJS.ErrnoException) => expect(error.code).toBe('ECONNRESET'));
    });
    await expect(f.foreground(controller.signal)).rejects.toBe(reason);
    expect(f.dumps).toEqual(['shell dumpsys window windows']);
  });
});

test('a silent display command leaves time for adb without waiting for a graceful exit', async () => {
  const f = fixture('window-stalled', 'stall');
  await f.run(async (requests) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const reading = f.foreground();
      await vi.waitFor(() =>
        expect(requests.some((r) => r.startsWith('window-displays '))).toBe(true),
      );
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.waitFor(() => expect(f.dumps).toEqual(hostReads));
      await expect(reading).resolves.toMatchObject({ package: 'com.host' });
      expect(requests.some((r) => r.startsWith('quit '))).toBe(false);
      expect(f.displayTimeoutMs()).toBeGreaterThan(0);
      expect(f.displayTimeoutMs()).toBeLessThanOrEqual(8_000);
    } finally {
      vi.useRealTimers();
    }
  });
});

test('a helper that dies during authentication leaves the display read to the host', async () => {
  const f = fixture('window-dead', () => payload(focusedWindow('com.other')));
  await f.run(async (requests, server) => {
    const session = await f.session();
    expect(session).toBeDefined();
    server.once('connection', () => markAndroidSnapshotHelperSessionDead(session!));
    await expect(f.foreground()).resolves.toMatchObject({ package: 'com.host' });
    expect(f.dumps).toEqual(hostReads);
    expect(requests.some((r) => r.startsWith('window-displays '))).toBe(false);
  });
});

test.each(['answered', 'refused'])(
  'the host verifies a display read from a retired session (%s)',
  async (mode) => {
    let retire: () => void;
    const f = fixture(`window-retired-${mode}`, () => {
      retire();
      return mode === 'refused' ? refusal : payload(focusedWindow('com.other'));
    });
    await f.run(async (requests) => {
      const session = await f.session();
      expect(session).toBeDefined();
      retire = () => markAndroidSnapshotHelperSessionDead(session!);
      await expect(f.foreground()).resolves.toMatchObject({ package: 'com.host' });
      expect(f.dumps).toEqual(hostReads);
      expect(requests.filter((r) => r.startsWith('window-displays '))).toHaveLength(1);
    });
  },
);

test.each([
  ['unknown format', 'mCurrentFocus=Window{1 u0 com.example/.MainActivity}'],
  [
    'legacy focus token instead of a direct activity record',
    focusedWindow('com.example').replace(
      /mFocusedApp=(.*)/,
      'mFocusedApp=AppWindowToken{d4e5f6 token=Token{aabbcc $1}}',
    ),
  ],
  [
    'notification shade over a resumed app',
    focusedWindow('com.example').replace('com.example/.MainActivity', 'NotificationShade') +
      'mResumedActivity: ActivityRecord{abc u0 com.example/.MainActivity t1}',
  ],
  [
    'a different activity of the same app',
    focusedWindow('com.example').replace('.MainActivity}', '.OldActivity}'),
  ],
  ['different focused window', focusedWindow('com.example').replace('com.example', 'com.other')],
  [
    'new activity above the focused app',
    focusedWindow('com.example').replace(
      '  * ActivityRecord',
      '  * ActivityRecord{def u0 com.android.settings/.Settings t1}\n  * ActivityRecord',
    ),
  ],
])('the host verifies an uncertain display dump (%s)', async (mode, dump) => {
  const f = fixture(`window-${mode}`, () => payload(dump));
  await f.run(async (requests) => {
    await expect(f.foreground()).resolves.toMatchObject({ package: 'com.host' });
    expect(f.dumps).toEqual(hostReads);
    expect(requests.filter((r) => r.startsWith('window-displays '))).toHaveLength(1);
  });
});
