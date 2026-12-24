import { promises as fs } from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { bindTestCommandHost } from '@agent-device/test-kit';
import assert from 'node:assert/strict';
import { AppError } from '@agent-device/kernel/errors';
import { copyCoreDeviceRunnerFile } from '../physical-device-files.ts';
import { IOS_DEVICE } from '../../__tests__/device-fixtures.ts';
import { withFakeAppleTool, type FakeAppleToolScript } from '../../__tests__/fake-apple-tool.ts';
import { mkdtempForTest } from '../../__tests__/tmp-dir.ts';

/**
 * `copyCoreDeviceRunnerFile` copies one file out of the runner's app data container. The container
 * is owned by whichever bundle id Xcode happened to install the runner under, so the copy tries the
 * candidate bundle ids in order. The shapes below pin the retry boundary (one success stops the
 * loop) and each source of the reported message.
 */
/** devicectl's own text; the bundle id is appended so that a test can tell the candidates apart. */
const missingContainer = (bundleId: string) =>
  `ERROR: An unknown error occurred. (com.apple.dt.CoreDeviceError error -1 (0xFFFFFFFF))
           The operation couldn’t be completed. (ContainerLookupErrorDomain error -1.) ${bundleId}`;

bindTestCommandHost();

test('copyCoreDeviceRunnerFile copies with the app data container domain', async () => {
  const calls = await runCopy(() => '');
  assert.equal(calls.length, 1);
  const args = calls[0]!;
  assert.deepEqual(args.slice(0, 4), ['devicectl', 'device', 'copy', 'from']);
  assert.equal(args[args.indexOf('--source') + 1], '/tmp/shot.png');
  assert.equal(args[args.indexOf('--destination') + 1], '/out/shot.png');
  assert.equal(args[args.indexOf('--domain-type') + 1], 'appDataContainer');
});

test('copyCoreDeviceRunnerFile retries the next runner container and stops at the one that answers', async () => {
  // The container is owned by whichever bundle id the runner was installed under, so a miss must
  // move to the next candidate rather than fail the copy, and the hit must stop the loop there.
  let attempts = 0;
  const calls = await runCopy((args) => {
    attempts += 1;
    return attempts === 1 ? { exitCode: 1, stderr: missingContainer(domainIdentifier(args)) } : '';
  });
  assert.equal(calls.length, 2);
  assert.notEqual(domainIdentifier(calls[0]!), domainIdentifier(calls[1]!));
});

test('copyCoreDeviceRunnerFile reports the last container error', async () => {
  const calls: string[][] = [];
  await assert.rejects(
    async () =>
      await withFakeAppleTool(
        (args) => {
          calls.push(args);
          return { exitCode: 1, stderr: missingContainer(domainIdentifier(args)) };
        },
        async () =>
          await copyCoreDeviceRunnerFile(IOS_DEVICE, '/tmp/shot.png', '/out/shot.png', process.env),
        { device: IOS_DEVICE },
      ),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : '';
      // Every candidate container is tried, and the report names the last one alone.
      assert.ok(calls.length >= 2, 'every candidate container must be tried');
      assert.ok(domainIdentifier(calls[0]!) !== domainIdentifier(calls[1]!));
      assert.ok(message.endsWith(missingContainer(domainIdentifier(calls.at(-1)!))), message);
      return true;
    },
  );
});

test.each([
  ['the first container', 0],
  ['the second container', 1],
])(
  'copyCoreDeviceRunnerFile reports a failure of %s over a missing container',
  async (_name, lockedAttempt) => {
    let attempts = 0;
    await assertCopyFailure((args) => {
      const attempt = attempts++;
      const stderr =
        attempt === lockedAttempt
          ? 'ERROR: The device is locked.'
          : missingContainer(domainIdentifier(args));
      return { exitCode: 1, stderr };
    }, /Failed to copy runner file from iOS device: ERROR: The device is locked\.$/);
    assert.equal(attempts, 2);
  },
);

test('copyCoreDeviceRunnerFile falls back to stdout when stderr is empty', async () => {
  await assertCopyFailure(
    () => ({ exitCode: 1, stdout: '  container unavailable  ' }),
    /Failed to copy runner file from iOS device: container unavailable/,
  );
});

test('copyCoreDeviceRunnerFile keeps the exit code and output of the failed copy', async () => {
  await withFakeAppleTool(
    () => ({ exitCode: 3, stdout: 'progress', stderr: 'ERROR: copy failed' }),
    async () =>
      await assert.rejects(
        copyCoreDeviceRunnerFile(IOS_DEVICE, '/tmp/shot.png', '/out/shot.png', process.env),
        (error: unknown) => {
          assert.ok(error instanceof AppError);
          const { exitCode, stdout, stderr, hint } = error.details ?? {};
          assert.deepEqual([exitCode, stdout, stderr], [3, 'progress', 'ERROR: copy failed']);
          assert.match(String(hint), /^Unlock the device and retry; file copy/);
          return true;
        },
      ),
    { device: IOS_DEVICE },
  );
});

test('copyCoreDeviceRunnerFile names the exit code when the copy said nothing', async () => {
  await assertCopyFailure(
    () => ({ exitCode: 3, stdout: '', stderr: '' }),
    /Failed to copy runner file from iOS device: devicectl exited with code 3/,
  );
});

test('copyCoreDeviceRunnerFile refuses to start once the deadline is spent', async () => {
  const calls: string[][] = [];
  await assert.rejects(
    async () =>
      await withFakeAppleTool(
        (args) => {
          calls.push(args);
          return '';
        },
        async () =>
          await copyCoreDeviceRunnerFile(
            IOS_DEVICE,
            '/tmp/shot.png',
            '/out/shot.png',
            process.env,
            0,
          ),
        { device: IOS_DEVICE },
      ),
    (error: unknown) => {
      // The message alone says only "timed out"; the typed step is what tells the caller the
      // spent deadline was the file copy's, not another phase of the physical-device flow.
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'COMMAND_FAILED');
      assert.match(error.message, /iOS runner file copy timed out after 0ms/);
      assert.equal(error.details?.step, 'runner file copy');
      assert.equal(error.details?.timeoutMs, 0);
      assert.match(String(error.details?.hint), /Unlock the device/);
      return true;
    },
  );
  assert.deepEqual(calls, []);
});

test('copyCoreDeviceRunnerFile attaches an unlock hint on locked-device failure', async () => {
  await assert.rejects(
    async () =>
      await withFakeAppleTool(
        () => ({ exitCode: 1, stderr: 'ERROR: The device is locked.' }),
        async () =>
          await copyCoreDeviceRunnerFile(IOS_DEVICE, '/tmp/shot.png', '/out/shot.png', process.env),
        { device: IOS_DEVICE },
      ),
    (error: unknown) =>
      error instanceof AppError && /Unlock the device/.test(String(error.details?.hint)),
  );
});

function domainIdentifier(args: string[]): string {
  return args[args.indexOf('--domain-identifier') + 1] ?? '';
}

async function runCopy(script: FakeAppleToolScript): Promise<string[][]> {
  return await withFakeAppleTool(
    script,
    async ({ calls }) => {
      await copyCoreDeviceRunnerFile(IOS_DEVICE, '/tmp/shot.png', '/out/shot.png', process.env);
      return calls;
    },
    { device: IOS_DEVICE },
  );
}

async function assertCopyFailure(script: FakeAppleToolScript, message: RegExp): Promise<void> {
  await assert.rejects(
    async () =>
      await withFakeAppleTool(
        script,
        async () =>
          await copyCoreDeviceRunnerFile(IOS_DEVICE, '/tmp/shot.png', '/out/shot.png', process.env),
        { device: IOS_DEVICE },
      ),
    message,
  );
}

test('copyCoreDeviceRunnerFile supports appGroupDataContainer with parent dirs and hints', async () => {
  const outPath = path.join(
    await mkdtempForTest('agent-device-app-group-'),
    'nested',
    'state.json',
  );
  const copy = () =>
    copyCoreDeviceRunnerFile(IOS_DEVICE, 'Library/state.json', outPath, process.env, undefined, {
      domain: 'appGroupDataContainer',
      domainIdentifier: 'group.com.example.shared',
    });
  const calls = await withFakeAppleTool(
    () => '',
    async ({ calls }) => (await copy(), calls),
    {
      device: IOS_DEVICE,
    },
  );
  assert.equal(calls[0]?.[calls[0].indexOf('--domain-type') + 1], 'appGroupDataContainer');
  assert.equal(domainIdentifier(calls[0]!), 'group.com.example.shared');
  assert.equal((await fs.stat(path.dirname(outPath))).isDirectory(), true);
  await assert.rejects(
    () =>
      withFakeAppleTool(() => ({ exitCode: 1, stderr: 'Developer Mode is disabled' }), copy, {
        device: IOS_DEVICE,
      }),
    (error: unknown) =>
      error instanceof AppError && /Developer Mode/.test(String(error.details?.hint)),
  );
});
