import { afterEach, expect, test } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import type net from 'node:net';
import {
  openDisplayDensityScope,
  recordDisplayDensity,
} from '@agent-device/host-kit/display-density-scope';
import { withAndroidAdbProvider } from './adb-executor.ts';
import { fillAndroid } from './text-input.ts';
import { pressAndroid, backAndroid } from './input-actions.ts';
import { screenshotAndroid } from './screenshot.ts';
import { readAndroidFillTargetBeforeMutation } from './fill-verification.ts';
import { resetAndroidSnapshotHelperSessions } from './snapshot-helper-session-lifecycle.ts';
import {
  createPersistentSnapshotHelperProvider,
  type FakeAndroidProcess,
} from './__tests__/snapshot-helper-session.fixtures.ts';
import { ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT } from './__tests__/test-utils/android-snapshot-helper.ts';
import { ANDROID_EMULATOR as device } from './__tests__/test-utils/device-fixtures.ts';
import { mkdtempForTest } from './__tests__/test-utils/android-host-test-setup.ts';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+b9xkAAAAASUVORK5CYII=',
  'base64',
);
const helper = { helperSessionScope: 'daemon-session' } as const;
afterEach(resetAndroidSnapshotHelperSessions);

function fixture(response: Record<string, string>, screenshotBody: Buffer = png) {
  const calls: (readonly string[])[] = [];
  const requests: string[] = [];
  const processes: FakeAndroidProcess[] = [];
  const servers: net.Server[] = [];
  let value = '';
  const provider = createPersistentSnapshotHelperProvider({
    calls,
    processes,
    servers,
    spawnArgs: [],
    sessionRequests: requests,
    sessionCommands: ['input', 'screenshot', 'focus', 'snapshot-immediate'],
    sessionCommand: (command) =>
      /^(input|screenshot|focus) /.test(command) ? response : undefined,
    sessionCommandBody: (command) =>
      command.startsWith('screenshot ') ? screenshotBody : undefined,
    sessionXml: () =>
      `<hierarchy><node package="com.example" resource-id="com.example:id/field" class="android.widget.EditText" focused="true" editable="true" text="${value}" bounds="[0,0][200,100]"/></hierarchy>`,
  });
  const exec = provider.exec;
  provider.exec = async (args, options) => {
    if (args[0] === 'shell' && args[1] === 'input') {
      calls.push(args);
      if (args[2] === 'text') value += args[3];
      if (args.includes('KEYCODE_DEL')) value = '';
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'exec-out') {
      calls.push(args);
      return { exitCode: 0, stdout: '', stderr: '', stdoutBuffer: png };
    }
    return await exec(args, options);
  };
  return {
    calls,
    requests,
    processes,
    servers,
    provider: { ...provider, snapshotHelperArtifact: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT },
  };
}

const refused = {
  ok: 'false',
  errorType: 'java.lang.IllegalStateException',
  message: 'Input injection refused',
};

const noEditableFieldRefused = {
  ok: 'false',
  errorType: 'java.lang.IllegalStateException',
  message: 'No editable field at the fill point',
};

test('a validated no-injection refusal completes fill through adb without a helper resend', async () => {
  const f = fixture({ ...refused, injected: 'false' });
  await withAndroidAdbProvider(f.provider, { serial: device.id }, async () => {
    await fillAndroid(device, 10, 10, 'chips', 0, helper);
    expect(
      (await readAndroidFillTargetBeforeMutation(device, 10, 10, helper))?.targetInput?.text,
    ).toBe('chips');
  });
  expect(f.calls.filter((args) => args[0] === 'shell' && args[2] === 'text')).toHaveLength(1);
  expect(f.requests.filter((request) => request.startsWith('input '))).toHaveLength(1);
  expect(f.requests.some((request) => request.startsWith('quit '))).toBe(true);
});

test('a no-editable-field fill refusal is final and never falls back to adb shell input', async () => {
  const f = fixture({ ...noEditableFieldRefused, injected: 'false' });
  await expect(
    withAndroidAdbProvider(f.provider, { serial: device.id }, () =>
      fillAndroid(device, 10, 10, 'chips', 0, helper),
    ),
  ).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    message: 'No editable field at the fill point',
    details: { dispatched: 'no' },
  });
  expect(f.calls.some((args) => args[0] === 'shell' && args[1] === 'input')).toBe(false);
  expect(f.requests.filter((request) => request.startsWith('input '))).toHaveLength(1);
  expect(f.requests.some((request) => request.startsWith('quit '))).toBe(false);
});

test.each([undefined, 'true', 'unknown'])(
  'the same refusal with injected=%s never resends input',
  async (injected) => {
    const f = fixture(injected ? { ...refused, injected } : refused);
    await expect(
      withAndroidAdbProvider(f.provider, { serial: device.id }, () =>
        fillAndroid(device, 10, 10, 'chips', 0, helper),
      ),
    ).rejects.toMatchObject({ details: { dispatched: 'unknown' } });
    expect(f.calls.some((args) => args[0] === 'shell' && args[1] === 'input')).toBe(false);
  },
);

test.each<Record<string, string>>([
  {
    ok: 'false',
    errorType: 'java.lang.IllegalStateException',
    message: 'Screen capture was unavailable',
  },
  { ok: 'true', requestId: 'wrong-request' },
])(
  'a failed helper screenshot %j stops its session and captures a PNG through screencap',
  async (response) => {
    const f = fixture(response);
    const dir = await mkdtempForTest('android-helper-screenshot-fallback-');
    const output = path.join(dir, 'fallback.png');
    await withAndroidAdbProvider(f.provider, { serial: device.id }, async () => {
      await readAndroidFillTargetBeforeMutation(device, 10, 10, helper);
      await screenshotAndroid(device, output);
    });
    expect(await fs.readFile(output)).toEqual(png);
    expect(f.requests.filter((request) => request.startsWith('screenshot '))).toHaveLength(1);
    expect(f.requests.some((request) => request.startsWith('quit '))).toBe(true);
    expect(
      f.calls.filter((args) => args[0] === 'exec-out' && args.includes('screencap')),
    ).toHaveLength(1);
  },
);

test.each<[string, Record<string, string>, object, number]>([
  [
    'one display',
    { displayCount: '1', displayRotation: '1' },
    { displayRotation: 'landscape-left' },
    0,
  ],
  ['two displays', { displayCount: '2', displayRotation: '1' }, {}, 0],
  ['a rotation mid-capture', { displayCount: '1' }, {}, 0],
  ['unavailable display facts', {}, { displayRotation: 'landscape-right' }, 1],
])(
  'a helper screenshot from %s reports its rotation facts without screencap',
  async (_name, displays, facts, dumpsysReads) => {
    const f = fixture({ ok: 'true', ...displays });
    const exec = f.provider.exec;
    f.provider.exec = async (args, options) => {
      if (args[0] === 'shell' && args[1] === 'dumpsys' && args[2] === 'display') {
        f.calls.push(args);
        return { exitCode: 0, stdout: '  mCurrentOrientation=3\n', stderr: '' };
      }
      return await exec(args, options);
    };
    const dir = await mkdtempForTest('android-helper-screenshot-rotation-');
    const output = path.join(dir, 'helper.png');
    await withAndroidAdbProvider(f.provider, { serial: device.id }, async () => {
      await readAndroidFillTargetBeforeMutation(device, 10, 10, helper);
      expect(await screenshotAndroid(device, output)).toEqual(facts);
    });
    expect(await fs.readFile(output)).toEqual(png);
    expect(f.requests.filter((request) => request.startsWith('screenshot '))).toHaveLength(1);
    expect(f.calls.filter((args) => args[1] === 'dumpsys' && args[2] === 'display')).toHaveLength(
      dumpsysReads,
    );
    expect(f.calls.some((args) => args[0] === 'exec-out')).toBe(false);
  },
);

test('a helper screenshot returns the exact raw PNG and display facts', async () => {
  const f = fixture({ ok: 'true', displayCount: '1', displayRotation: '1', densityDpi: '421' });
  const dir = await mkdtempForTest('android-helper-screenshot-raw-');
  const output = path.join(dir, 'helper.png');
  const scope = openDisplayDensityScope();
  await withAndroidAdbProvider(f.provider, { serial: device.id }, async () => {
    await readAndroidFillTargetBeforeMutation(device, 10, 10, helper);
    await scope.run(async () => {
      expect(await screenshotAndroid(device, output)).toEqual({
        displayRotation: 'landscape-left',
      });
    });
  });
  expect(await fs.readFile(output)).toEqual(png);
  expect(scope.measured(device.id)).toBe(421 / 160);
  expect(f.requests.filter((request) => request.startsWith('screenshot '))).toHaveLength(1);
  expect(f.calls.some((args) => args[0] === 'exec-out')).toBe(false);
});

test.each<Record<string, string>>([
  { byteLength: '' },
  { byteLength: 'abc' },
  { byteLength: '01' },
  { byteLength: String(png.length + 1) },
  { byteLength: String(png.length - 1) },
  { requestId: 'stale-request' },
  { ok: 'false', message: 'Screen capture was unavailable' },
])('a bad raw screenshot response %j falls back to screencap', async (response) => {
  const f = fixture({ ok: 'true', ...response });
  const dir = await mkdtempForTest('android-helper-screenshot-raw-fallback-');
  const output = path.join(dir, 'fallback.png');
  await withAndroidAdbProvider(f.provider, { serial: device.id }, async () => {
    await readAndroidFillTargetBeforeMutation(device, 10, 10, helper);
    await screenshotAndroid(device, output);
  });
  expect(await fs.readFile(output)).toEqual(png);
  expect(f.requests.filter((request) => request.startsWith('screenshot '))).toHaveLength(1);
  expect(
    f.calls.filter((args) => args[0] === 'exec-out' && args.includes('screencap')),
  ).toHaveLength(1);
});

test('a Base64-only screenshot response is not accepted as raw PNG', async () => {
  const f = fixture({ ok: 'true', payloadBase64: png.toString('base64') }, Buffer.alloc(0));
  const dir = await mkdtempForTest('android-helper-screenshot-base64-');
  const output = path.join(dir, 'fallback.png');
  await withAndroidAdbProvider(f.provider, { serial: device.id }, async () => {
    await readAndroidFillTargetBeforeMutation(device, 10, 10, helper);
    await screenshotAndroid(device, output);
  });
  expect(await fs.readFile(output)).toEqual(png);
  expect(
    f.calls.filter((args) => args[0] === 'exec-out' && args.includes('screencap')),
  ).toHaveLength(1);
});

test.each<[Record<string, string>, number | undefined]>([
  [{ densityDpi: '421' }, 421 / 160],
  [{}, undefined],
  [{ densityDpi: '0' }, undefined],
  [{ densityDpi: '420.5' }, undefined],
  [{ densityDpi: '420', displayCount: '2' }, undefined],
  [{ densityDpi: '420', displayRotation: '' }, undefined],
  [{ densityDpi: '420', displayRotation: '4' }, undefined],
])(
  'a screenshot replaces prior density with its own usable reading for %j',
  async (headers, expected) => {
    const f = fixture({
      ok: 'true',
      displayCount: '1',
      displayRotation: '1',
      ...headers,
    });
    const dir = await mkdtempForTest('android-helper-screenshot-density-');
    const scope = openDisplayDensityScope();
    await withAndroidAdbProvider(f.provider, { serial: device.id }, async () => {
      await readAndroidFillTargetBeforeMutation(device, 10, 10, helper);
      await scope.run(async () => {
        recordDisplayDensity(device.id, 3, 'screenshot');
        await screenshotAndroid(device, path.join(dir, 'helper.png'));
      });
    });
    expect(scope.measured(device.id)).toBe(expected);
  },
);

test('a cached ended helper is retired before a pointer command takes the host path', async () => {
  const f = fixture({ ok: 'true' });
  await withAndroidAdbProvider(f.provider, { serial: device.id }, async () => {
    await readAndroidFillTargetBeforeMutation(device, 10, 10, helper);
    const exited = once(f.processes[0]!, 'close');
    f.processes[0]!.kill();
    await exited;
    await pressAndroid(device, 10, 10);
  });
  expect(f.requests.some((request) => request.startsWith('input '))).toBe(false);
  expect(f.calls.filter((args) => args[0] === 'shell' && args[2] === 'tap')).toHaveLength(1);
  expect(f.calls.some((args) => args[0] === 'forward' && args[1] === '--remove')).toBe(true);
});

test.each([
  ['tap', () => pressAndroid(device, 10, 10), 'tap'],
  ['back', () => backAndroid(device), 'keyevent'],
] as const)(
  'a %s whose helper is gone before the host sees its exit uses the host input path once',
  async (_kind, action, shellInput) => {
    const f = fixture({ ok: 'true' });
    await withAndroidAdbProvider(f.provider, { serial: device.id }, async () => {
      await readAndroidFillTargetBeforeMutation(device, 10, 10, helper);
      // The helper no longer listens, but its process has not reported an exit yet.
      await new Promise((resolve) => f.servers[0]!.close(resolve));
      expect(f.processes[0]!.exitCode).toBeNull();
      await action();
    });
    expect(f.requests.some((request) => request.startsWith('input '))).toBe(false);
    expect(
      f.calls.filter(
        (args) => args[0] === 'shell' && args[1] === 'input' && args[2] === shellInput,
      ),
    ).toHaveLength(1);
  },
);

test.each([
  ['tap', () => pressAndroid(device, 10, 10)],
  ['key', () => backAndroid(device)],
] as const)(
  'a typed no-injection %s refusal uses the host input path once',
  async (_kind, action) => {
    const f = fixture({ ...refused, injected: 'false' });
    await withAndroidAdbProvider(f.provider, { serial: device.id }, async () => {
      await readAndroidFillTargetBeforeMutation(device, 10, 10, helper);
      await action();
    });
    expect(f.requests.filter((request) => request.startsWith('input '))).toHaveLength(1);
    expect(f.calls.filter((args) => args[0] === 'shell' && args[1] === 'input')).toHaveLength(1);
  },
);

test('an uncorrelated no-injection reply cannot authorize a mutation resend', async () => {
  const f = fixture({ ...refused, injected: 'false', requestId: 'wrong-request' });
  await expect(
    withAndroidAdbProvider(f.provider, { serial: device.id }, () =>
      fillAndroid(device, 10, 10, 'chips', 0, helper),
    ),
  ).rejects.toMatchObject({ details: { dispatched: 'unknown' } });
  expect(f.calls.some((args) => args[0] === 'shell' && args[1] === 'input')).toBe(false);
});

test.each(['tap', 'back'])(
  'cancellable %s preserves the host signal with a live helper',
  async (kind) => {
    const f = fixture({ ok: 'true' });
    const signal = new AbortController().signal;
    const exec = f.provider.exec;
    f.provider.exec = async (args, options) => {
      if (args[0] === 'shell' && args[1] === 'input') expect(options?.signal).toBe(signal);
      return await exec(args, options);
    };
    await withAndroidAdbProvider(f.provider, { serial: device.id }, async () => {
      await readAndroidFillTargetBeforeMutation(device, 10, 10, helper);
      if (kind === 'tap') await pressAndroid(device, 10, 10, { signal });
      else await backAndroid(device, { signal });
    });
    expect(f.requests.some((request) => request.startsWith('input '))).toBe(false);
    expect(f.calls.filter((args) => args[0] === 'shell' && args[1] === 'input')).toHaveLength(1);
  },
);
