import { afterEach, beforeEach, test } from 'vitest';
import './test-utils/android-host-test-setup.ts';
import assert from 'node:assert/strict';
import { AppError } from '@agent-device/kernel/errors';
import { ANDROID_EMULATOR } from './test-utils/device-fixtures.ts';
import { ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT } from './test-utils/android-snapshot-helper.ts';
import { fillAndroid } from '../text-input.ts';
import { pressAndroid } from '../input-actions.ts';
import { captureAndroidUiHierarchy } from '../snapshot.ts';
import { withAndroidAdbProvider, type AndroidAdbProvider } from '../adb-executor.ts';
import {
  holdAndroidSnapshotHelperSessionForOperation,
  resetAndroidSnapshotHelperSessions,
} from '../snapshot-helper-session-lifecycle.ts';
import { getAndroidSnapshotHelperSessionDeviceKey } from '../snapshot-helper-retirement.ts';
import type { AndroidHelperSessionScope } from '../snapshot-helper-types.ts';
import {
  createPersistentSnapshotHelperProvider,
  isAndroidHelperForwardRemoval,
  type FakeAndroidProcess,
} from './snapshot-helper-session.fixtures.ts';

beforeEach(resetAndroidSnapshotHelperSessions);
afterEach(resetAndroidSnapshotHelperSessions);

type FillWorld = {
  calls: (readonly string[])[];
  spawnArgs: (readonly string[])[];
  processes: FakeAndroidProcess[];
  captures: number;
  helperInputs: string[];
  helperTaps: number;
  providerFills: string[];
  provider: AndroidAdbProvider;
};

function createFillWorld(
  options: {
    providerText?: boolean;
    helperInputFails?: boolean;
    shellTextError?: Error;
    beforeShellText?: () => Promise<unknown>;
  } = {},
): FillWorld {
  let fieldText = 'old';
  const world = {
    calls: [],
    spawnArgs: [],
    processes: [],
    captures: 0,
    helperInputs: [],
    helperTaps: 0,
    providerFills: [],
  } as unknown as FillWorld;
  const persistent = createPersistentSnapshotHelperProvider({
    calls: world.calls,
    spawnArgs: world.spawnArgs,
    processes: world.processes,
    sessionCommands: ['input', 'snapshot-immediate'],
    sessionInput: (input) => {
      if (input.kind === 'tap') {
        world.helperTaps += 1;
        return;
      }
      world.helperInputs.push(input.text ?? '');
      fieldText = input.text ?? '';
    },
    sessionCommand: (command) =>
      options.helperInputFails && command.startsWith('input')
        ? { ok: 'false', injected: 'unknown', errorType: 'IllegalStateException' }
        : undefined,
    sessionSnapshotMetadata: () => ({ cacheInvalidated: 'true', missingRootWindowTypes: '' }),
    sessionXml: () => {
      world.captures += 1;
      return fieldXml(fieldText);
    },
  });
  world.provider = {
    ...persistent,
    snapshotHelperArtifact: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
    exec: async (args, execOptions) => {
      if (args.join(' ') === 'shell input keyevent KEYCODE_DEL') fieldText = '';
      if (args.join(' ') === 'shell input tap 10 10') world.calls.push(args);
      if (args[0] === 'shell' && args[1] === 'input' && args[2] === 'text') {
        world.calls.push(args);
        await options.beforeShellText?.();
        if (options.shellTextError) throw options.shellTextError;
        fieldText = args[3] ?? '';
      }
      if (
        args.includes('--show-versioncode') ||
        args.join(' ') === 'shell pm path com.callstack.agentdevice.snapshothelper' ||
        args[0] === 'pull'
      ) {
        return await persistent.exec(args, execOptions);
      }
      if (args[0] === 'install') return { exitCode: 0, stdout: 'Success\n', stderr: '' };
      if (args[0] === 'shell' && args[1] !== 'am') return { exitCode: 0, stdout: '', stderr: '' };
      return await persistent.exec(args, execOptions);
    },
    ...(options.providerText
      ? {
          text: async (request) => {
            world.providerFills.push(request.text);
            fieldText = request.text;
          },
        }
      : {}),
  };
  return world;
}

async function runFill(
  world: FillWorld,
  scope?: AndroidHelperSessionScope,
  before?: () => Promise<unknown>,
): Promise<void> {
  await withAndroidAdbProvider(world.provider, { serial: ANDROID_EMULATOR.id }, async () => {
    await before?.();
    await fillAndroid(
      ANDROID_EMULATOR,
      10,
      10,
      'hello',
      0,
      scope ? { helperSessionScope: scope } : {},
    );
  });
}

function helperStops(world: FillWorld): number {
  return world.calls.filter(isAndroidHelperForwardRemoval).length;
}

function shellTextInputs(world: FillWorld): number {
  return world.calls.filter((args) => args[1] === 'input' && args[2] === 'text').length;
}

function shellFocusTaps(world: FillWorld): number {
  return world.calls.filter((args) => args.join(' ') === 'shell input tap 10 10').length;
}

test('an app-less fill starts and stops one helper across its pre-read and verification samples', async () => {
  const world = createFillWorld();

  await runFill(world);

  // Three fresh captures: the pre-mutation read and the two settled verification samples.
  assert.equal(world.captures, 3);
  assert.equal(world.spawnArgs.length, 1);
  assert.equal(helperStops(world), 1);
  assert.equal(world.processes[0]?.exitCode, 0);
  // The held helper serves reads only: the focus tap and the text still go over the shell channel.
  assert.deepEqual(world.helperInputs, []);
  assert.equal(world.helperTaps, 0);
  assert.equal(shellFocusTaps(world), 1);
  assert.equal(shellTextInputs(world), 1);
});

test('other commands on the device piggyback on the helper an app-less fill holds', async () => {
  let spawnsDuringFill: number | undefined;
  let stopsDuringFill: number | undefined;
  let helperRunningDuringFill: boolean | undefined;
  const world = createFillWorld({
    beforeShellText: async () => {
      // An unrelated command-scope read and a tap arrive while the fill types.
      await captureAndroidUiHierarchy(ANDROID_EMULATOR, {});
      await pressAndroid(ANDROID_EMULATOR, 50, 50);
      spawnsDuringFill = world.spawnArgs.length;
      stopsDuringFill = helperStops(world);
      helperRunningDuringFill = world.processes[0]?.exitCode === null;
    },
  });

  await runFill(world);

  assert.equal(spawnsDuringFill, 1);
  assert.equal(stopsDuringFill, 0);
  assert.equal(helperRunningDuringFill, true);
  // The unrelated tap reused the held helper; the fill's own input stayed on the shell channel.
  assert.equal(world.helperTaps, 1);
  assert.deepEqual(world.helperInputs, []);
  assert.equal(shellFocusTaps(world), 1);
  assert.equal(shellTextInputs(world), 1);
  // The pre-read, the unrelated read, and the two verification samples.
  assert.equal(world.captures, 4);
  assert.equal(world.spawnArgs.length, 1);
  assert.equal(helperStops(world), 1);
});

test('a daemon-session fill keeps its helper and dispatches over helper input', async () => {
  const world = createFillWorld();

  await runFill(world, 'daemon-session');

  assert.equal(world.captures, 3);
  assert.equal(world.spawnArgs.length, 1);
  assert.equal(helperStops(world), 0);
  assert.equal(world.processes[0]?.exitCode, null);
  assert.deepEqual(world.helperInputs, ['hello']);
  assert.equal(shellTextInputs(world), 0);
});

test('provider-native text wins over a held helper in an app-less fill', async () => {
  const world = createFillWorld({ providerText: true });

  await runFill(world);

  assert.deepEqual(world.providerFills, ['hello']);
  assert.deepEqual(world.helperInputs, []);
  assert.equal(shellTextInputs(world), 0);
  assert.equal(world.spawnArgs.length, 1);
  assert.equal(helperStops(world), 1);
});

test('a failed helper input is not replayed over the shell channel', async () => {
  const world = createFillWorld({ helperInputFails: true });

  await assert.rejects(() => runFill(world, 'daemon-session'), AppError);

  assert.equal(shellTextInputs(world), 0);
});

for (const [name, error] of [
  ['an error', new AppError('COMMAND_FAILED', 'adb shell input failed')],
  ['cancellation', new DOMException('The operation was aborted.', 'AbortError')],
] as const) {
  test(`an app-less fill stops the helper it started on ${name}`, async () => {
    const world = createFillWorld({ shellTextError: error });

    await assert.rejects(() => runFill(world));

    assert.equal(world.captures, 1);
    assert.equal(world.spawnArgs.length, 1);
    assert.equal(helperStops(world), 1);
    assert.equal(world.processes[0]?.exitCode, 0);
  });
}

test('an app-less fill leaves running a helper another owner started', async () => {
  const world = createFillWorld();

  await runFill(world, undefined, () =>
    captureAndroidUiHierarchy(ANDROID_EMULATOR, { helperSessionScope: 'daemon-session' }),
  );

  assert.equal(world.captures, 4);
  assert.equal(world.spawnArgs.length, 1);
  assert.equal(helperStops(world), 0);
  assert.equal(world.processes[0]?.exitCode, null);
  assert.deepEqual(world.helperInputs, []);
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test('overlapping app-less fills on one device share the helper until the last one returns', async () => {
  // The first fill starts the helper, then waits at its text input for the second fill to start and
  // reach its own. The second waits there until the first has returned, so it still verifies over
  // the helper after the first fill left.
  const firstAtText = deferred();
  const secondAtText = deferred();
  const firstReturned = deferred();
  let textInputs = 0;
  const world = createFillWorld({
    beforeShellText: async () => {
      textInputs += 1;
      if (textInputs === 1) {
        firstAtText.resolve();
        await secondAtText.promise;
      } else {
        secondAtText.resolve();
        await firstReturned.promise;
      }
    },
  });
  const first = runFill(world).then(() => {
    const stops = helperStops(world);
    firstReturned.resolve();
    return stops;
  });
  const second = firstAtText.promise.then(() => runFill(world)).then(() => helperStops(world));

  assert.deepEqual(await Promise.all([first, second]), [0, 1]);
  assert.equal(world.spawnArgs.length, 1);
  assert.equal(world.processes[0]?.exitCode, 0);
  assert.equal(shellTextInputs(world), 2);
});

test('a fill nested in an operation hold leaves the helper to the outer hold', async () => {
  const world = createFillWorld();
  let stopsWhenFillReturned: number | undefined;

  await withAndroidAdbProvider(world.provider, { serial: ANDROID_EMULATOR.id }, async () => {
    await holdAndroidSnapshotHelperSessionForOperation(
      getAndroidSnapshotHelperSessionDeviceKey(ANDROID_EMULATOR),
      async () => {
        await fillAndroid(ANDROID_EMULATOR, 10, 10, 'hello');
        stopsWhenFillReturned = helperStops(world);
      },
    );
  });

  assert.equal(stopsWhenFillReturned, 0);
  assert.equal(world.spawnArgs.length, 1);
  assert.equal(helperStops(world), 1);
});

function fieldXml(text: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><hierarchy><node package="com.example" class="android.widget.EditText" text="${text}" resource-id="com.example:id/name" focused="true" bounds="[0,0][200,100]"/></hierarchy>`;
}
