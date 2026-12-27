import { screenRecordingDurableResource } from '@agent-device/capture-kit/screen-recording-session-resource';
import type { JsonObject } from '@agent-device/contracts/client';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { localRuntimeOwner } from '@agent-device/contracts/platform-runtime';
import { createHarmonyScreenRecorder } from '../recording/recorder.ts';
import { createHarmonyScreenRecordingOperations } from '../recording/runtime.ts';
import {
  harmonyCommandSuccess as success,
  harmonyDevice as device,
  harmonyRecordingHost as harmonyHost,
  harmonyRecordingInput as input,
} from '../recording/runtime.fixtures.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import {
  AppError,
  asAppError,
  createRequestCanceledError,
  normalizeError,
} from '@agent-device/kernel/errors';
import {
  createHarmonyHdcRunnerStub,
  createHarmonyHostStub,
  createHarmonyToolchainRoot,
  harmonyCommandPath,
} from '../toolbox.fixtures.ts';
import { createHarmonyCommandRunner } from '../command-host.ts';
import { HARMONY_HDC_MISSING_HINT } from '../toolchain-hint.ts';
import { DEFAULT_HARMONY_HDC_TIMEOUT_MS } from '../hdc.ts';

const DEVICE = { id: 'target-1' };

test('the HDC route bounds ordinary commands with its default timeout', async () => {
  const stub = createHarmonyHostStub();
  await stub.toolbox.hdc.runShell(DEVICE, ['uitest', 'uiInput', 'click', '10', '20']);

  assert.deepEqual(stub.commands[0], {
    executable: 'hdc',
    args: ['-t', 'target-1', 'shell', 'uitest', 'uiInput', 'click', '10', '20'],
    env: { PATH: '/usr/bin' },
    timeoutMs: DEFAULT_HARMONY_HDC_TIMEOUT_MS,
    allowFailure: undefined,
    signal: undefined,
  });
});

test('the HDC route preserves an operation-specific timeout', async () => {
  const stub = createHarmonyHostStub();
  await stub.toolbox.hdc.run(DEVICE, ['install', '-r', '/tmp/example.hap'], {
    timeoutMs: 180_000,
  });

  assert.equal(stub.commands[0]?.timeoutMs, 180_000);
});

test('the HDC route forwards a binding abort signal to an in-flight command', async () => {
  const controller = new AbortController();
  const stub = createHarmonyHostStub();

  await stub.toolbox.hdc.run(DEVICE, ['install', '-r', '/tmp/example.hap'], {
    signal: controller.signal,
  });

  // The host owns the child, so the plugin's job is to hand the signal over with the request.
  assert.equal(stub.commands[0]?.signal, controller.signal);
});

test('the HDC route escapes shell words for HDC quoting', async () => {
  const stub = createHarmonyHostStub();
  await stub.toolbox.hdc.runShell(DEVICE, ['uitest', 'uiInput', 'text', 'hello; reboot']);
  await stub.toolbox.hdc.runShell(DEVICE, [
    'uitest',
    'uiInput',
    'inputText',
    307,
    1334,
    '$(id) "x" `y`',
  ]);
  await stub.toolbox.hdc.run(DEVICE, ['file', 'recv', '/data/a.png', '/tmp/a.png']);

  assert.deepEqual(
    stub.commands.map((command) => [command.executable, command.args]),
    [
      ['hdc', ['-t', 'target-1', 'shell', 'uitest', 'uiInput', 'text', 'hello; reboot']],
      [
        'hdc',
        [
          '-t',
          'target-1',
          'shell',
          'uitest',
          'uiInput',
          'inputText',
          '307',
          '1334',
          '\\$(id) \\"x\\" \\`y\\`',
        ],
      ],
      ['hdc', ['-t', 'target-1', 'file', 'recv', '/data/a.png', '/tmp/a.png']],
    ],
  );
});

test('the HDC route refuses a raw shell argv before asking the host', async () => {
  const stub = createHarmonyHostStub();

  await assert.rejects(
    stub.toolbox.hdc.run(DEVICE, ['shell', 'uitest', 'uiInput', 'text', 'x']),
    (error: unknown) =>
      error instanceof Error &&
      'details' in error &&
      (error as { details?: { reason?: string } }).details?.reason ===
        'unguarded-device-shell-argv',
  );
  assert.equal(stub.commands.length, 0);
});

test('the HDC route spawns the HDC a documented root carries and puts that root on PATH', async () => {
  const root = createHarmonyToolchainRoot();
  const stub = createHarmonyHostStub({ env: { HDC_SDK_PATH: root, PATH: '/usr/bin' } });

  assert.deepEqual(await stub.toolbox.hdc.command(), {
    executable: path.join(root, 'hdc'),
    args: [],
  });
  await stub.toolbox.hdc.launch(['list', 'targets']);

  assert.equal(stub.commands[0]?.executable, path.join(root, 'hdc'));
  assert.deepEqual(harmonyCommandPath(stub.commands[0]!), [root, '/usr/bin']);
});

test('the HDC route answers a host spawn refusal with the curated toolchain error', async () => {
  // The host refused a spawn of the bare name it could not resolve from PATH.
  const stub = createHarmonyHostStub({
    reject: () => new AppError('TOOL_MISSING', 'hdc not found in PATH', { cmd: 'hdc' }),
  });

  await assert.rejects(
    // Any command, not only the discovery probe, gets the curated error.
    stub.toolbox.hdc.run(DEVICE, ['bm', 'dump', '-a']),
    (error: unknown) => {
      const failure = asAppError(error);
      assert.equal(failure.code, 'TOOL_MISSING');
      assert.equal(failure.message, 'hdc not found in PATH');
      assert.equal(failure.details?.hint, HARMONY_HDC_MISSING_HINT);
      return true;
    },
  );
});

test('the HDC route names the resolved path when the host refuses an absolute HDC', async () => {
  const root = createHarmonyToolchainRoot();
  const stub = createHarmonyHostStub({
    env: { HDC_SDK_PATH: root, PATH: '/usr/bin' },
    reject: () => new AppError('TOOL_MISSING', 'hdc not found in PATH', { cmd: 'hdc' }),
  });

  await assert.rejects(stub.toolbox.hdc.launch(['list', 'targets']), (error: unknown) => {
    const failure = asAppError(error);
    // The plugin resolved a documented root, so the message names where it looked.
    assert.equal(failure.message, `hdc not found at ${path.join(root, 'hdc')}`);
    return true;
  });
});

test('the HDC route leaves another host rejection as the host reported it', async () => {
  const canceled = createRequestCanceledError({ cmd: 'hdc' });
  const stub = createHarmonyHostStub({ reject: () => canceled });

  await assert.rejects(stub.toolbox.hdc.launch(['list', 'targets']), (error: unknown) =>
    Object.is(error, canceled),
  );
});

test('the command runner prefers the roots in the documented order', async () => {
  const hdcSdk = createHarmonyToolchainRoot();
  const deveco = createHarmonyToolchainRoot();
  const commands = createHarmonyCommandRunner(
    createHarmonyHostStub({ env: { HDC_SDK_PATH: hdcSdk, DEVECO_SDK_HOME: deveco } }).host,
  );

  assert.equal((await commands.resolveHdc()).executable, path.join(hdcSdk, 'hdc'));
});

test('the command runner derives the toolchains directory from the DevEco SDK layout', async () => {
  // The documented layout is <DEVECO_SDK_HOME>/default/openharmony/toolchains/hdc.
  const home = mkdtempForTestSync('harmony-deveco-');
  const toolchains = path.join(home, 'default', 'openharmony', 'toolchains');
  fs.mkdirSync(toolchains, { recursive: true });
  fs.writeFileSync(path.join(toolchains, 'hdc'), '#!/bin/sh\necho stub\n', { mode: 0o755 });
  const commands = createHarmonyCommandRunner(
    createHarmonyHostStub({ env: { DEVECO_SDK_HOME: home } }).host,
  );

  assert.equal((await commands.resolveHdc()).executable, path.join(toolchains, 'hdc'));
});

test('the command runner ignores a root whose hdc is not executable', async () => {
  const root = createHarmonyToolchainRoot();
  const commands = createHarmonyCommandRunner(
    createHarmonyHostStub({ env: { HDC_SDK_PATH: `${root}/missing`, PATH: '/bin' } }).host,
  );

  assert.equal(await commands.toolchainHdc(), undefined);
  assert.equal((await commands.resolveHdc()).executable, 'hdc');
});

test('the command runner dedupes a root already on PATH', async () => {
  const root = createHarmonyToolchainRoot();
  const stub = createHarmonyHostStub({
    env: { HDC_SDK_PATH: root, PATH: ['/usr/bin', root].join(path.delimiter) },
  });

  await stub.toolbox.hdc.launch(['list', 'targets']);

  assert.deepEqual(harmonyCommandPath(stub.commands[0]!), [root, '/usr/bin']);
});

test('the command runner streams with the same toolchain environment it runs with', async () => {
  // One root, one PATH preparation: a toolchain whose HDC needs a sibling executable on `PATH` has
  // to serve the streamed `hilog` as well as it serves a one-shot command.
  const root = createHarmonyToolchainRoot();
  const stub = createHarmonyHostStub({ env: { HDC_SDK_PATH: root, PATH: '/usr/bin' } });
  const commands = createHarmonyCommandRunner(stub.host);

  const stream = await commands.start(
    (await commands.resolveHdc()).executable,
    ['-t', 'target-1', 'shell', 'hilog', '-P', '456'],
    {
      output: { write: async () => {}, [Symbol.asyncDispose]: async () => {} },
      markerPath: '/sessions/s1/app-log.pid',
      allowFailure: true,
    },
  );

  assert.equal(stub.streams[0]?.executable, path.join(root, 'hdc'));
  assert.deepEqual(stub.streams[0]?.args, ['-t', 'target-1', 'shell', 'hilog', '-P', '456']);
  assert.deepEqual(harmonyCommandPath(stub.streams[0]!), [root, '/usr/bin']);
  assert.equal(stub.streams[0]?.markerPath, '/sessions/s1/app-log.pid');
  assert.equal(stub.streams[0]?.allowFailure, true);
  await stream.terminate();
  assert.equal((await stream.wait).exitCode, 0);
});

test.each([true, false])(
  'classifies a failed HDC report with target reachability %s',
  async (reachable) => {
    const hdc = createHarmonyHdcRunnerStub([
      { stderr: '[Fail]Device not connected' },
      reachable ? { stdout: 'hdc-connected\n' } : { exitCode: 1 },
    ]);
    const recorder = createHarmonyScreenRecorder(hdc);

    const error = await recorder
      .remove(device, '/data/local/tmp/capture.mp4')
      .catch(normalizeError);
    expect(error).toMatchObject({
      code: 'COMMAND_FAILED',
      message: 'HDC reported a failure: [Fail]Device not connected',
      details: { exitCode: 0, stderr: '[Fail]Device not connected' },
    });
    expect(typeof error === 'object' && error.details?.reason).toBe(
      reachable ? undefined : 'transport-failed',
    );
    expect(hdc.calls[1]).toMatchObject({ target: device.id, args: ['echo', 'hdc-connected'] });
  },
);

test('requires two fresh size samples after a failed staging probe', async () => {
  const stagedFileSize = vi
    .fn(async () => 12)
    .mockResolvedValueOnce(12)
    .mockRejectedValueOnce(new AppError('COMMAND_FAILED', 'HDC reported a failure'));
  const operations = createHarmonyScreenRecordingOperations({
    host: harmonyHost({ stagedFileSize }),
    device,
    owner: localRuntimeOwner('harmonyos'),
    signal: new AbortController().signal,
  });
  const started = await operations.screenRecordingStart(input());
  await expect(started.pendingHandle.transfer().finish()).resolves.toMatchObject({
    status: 'completed',
  });
  expect(stagedFileSize).toHaveBeenCalledTimes(4);
});

test.each([
  { outcome: 'repeated HDC failures', details: undefined, attempts: 40 },
  { outcome: 'an HDC timeout', details: { timeoutMs: 15_000 }, attempts: 1 },
])(
  'removes partial staging after $outcome and preserves library media',
  async ({ details, attempts }) => {
    const failure = new AppError('COMMAND_FAILED', 'HDC reported a failure', details);
    const staging: string[] = [];
    const stageMedia = vi.fn(
      async (_device: DeviceInfo, { remotePath }: { remotePath: string }) => {
        staging.push(remotePath);
        throw failure;
      },
    );
    const removeMedia = vi.fn(async () => true);
    const operations = createHarmonyScreenRecordingOperations({
      host: harmonyHost({
        stageMedia,
        remove: async (_device, remotePath) => {
          if (staging.at(-1) === remotePath) staging.pop();
          return true;
        },
        removeMedia,
      }),
      device,
      owner: localRuntimeOwner('harmonyos'),
      signal: new AbortController().signal,
    });
    const started = await operations.screenRecordingStart(input());
    await expect(started.pendingHandle.transfer().finish()).rejects.toBe(failure);
    expect(stageMedia).toHaveBeenCalledTimes(attempts);
    expect(staging).toEqual([]);
    expect(removeMedia).not.toHaveBeenCalled();
  },
);

test('stops staging when the initial staging removal times out', async () => {
  const failure = new AppError('COMMAND_FAILED', 'HDC reported a failure', { timeoutMs: 15_000 });
  const remove = vi.fn(async () => true).mockRejectedValueOnce(failure);
  const stageMedia = vi.fn(async () => true);
  const operations = createHarmonyScreenRecordingOperations({
    host: harmonyHost({ remove, stageMedia }),
    device,
    owner: localRuntimeOwner('harmonyos'),
    signal: new AbortController().signal,
  });
  const started = await operations.screenRecordingStart(input());
  await expect(started.pendingHandle.transfer().finish()).rejects.toBe(failure);
  expect(stageMedia).not.toHaveBeenCalled();
  expect(remove).toHaveBeenCalledTimes(2);
});

test('a fresh handle resumes acknowledged stop and then retires a checkpointed export', async () => {
  const outputPath = path.join(mkdtempForTestSync('harmony-recovery-'), 'record.mp4');
  const stop = vi.fn(async () => success());
  const complete = vi.fn(async () => {
    fs.writeFileSync(outputPath, 'export');
    return {};
  });
  const removeMedia = vi.fn(async () => true).mockResolvedValueOnce(false);
  const findMedia = vi
    .fn(async () => 'file://media/video')
    .mockRejectedValueOnce(
      new AppError('COMMAND_FAILED', 'disconnected', { reason: 'transport-failed' }),
    );
  const operations = createHarmonyScreenRecordingOperations({
    host: harmonyHost({ stop, complete, removeMedia, findMedia }),
    device,
    owner: localRuntimeOwner('harmonyos'),
    signal: new AbortController().signal,
  });
  const started = await operations.screenRecordingStart(input({ outputPath }));
  const metadata: JsonObject = {};
  const progress = {
    learned: metadata,
    record: (fact: JsonObject) => {
      Object.assign(metadata, fact);
    },
  };
  const recover = async () => {
    const recovered = await operations.screenRecordingReattach({
      envelope: { ...started.envelope, metadata },
    });
    assert.equal(recovered.status, 'active');
    await recovered.handle[Symbol.asyncDispose]();
    return recovered.handle;
  };
  await expect(started.pendingHandle.transfer().finish(progress)).resolves.toMatchObject({
    status: 'cleanup-pending',
    reason: 'transport-failed',
  });
  await expect((await recover()).finish(progress)).resolves.toMatchObject({
    status: 'cleanup-pending',
    reason: 'cleanup-unconfirmed',
  });
  expect(metadata.harmonyStagingRemoved).toBe(true);
  await expect((await recover()).finish(progress)).resolves.toMatchObject({
    status: 'completed',
    result: { outPath: outputPath, nativePathDisposition: 'retired' },
  });
  expect(stop).toHaveBeenCalledOnce();
  expect(complete).toHaveBeenCalledOnce();
  expect(removeMedia).toHaveBeenCalledTimes(2);
});

test.each([
  { lostExport: 'missing', source: 'library' },
  { lostExport: 'damaged', source: 'staging' },
  { lostExport: 'permission denied', source: 'library' },
])(
  'recovers a $lostExport checkpointed export from $source before cleanup',
  async ({ lostExport, source }) => {
    const sessionsDir = mkdtempForTestSync('harmony-recover-export-');
    const sessionDir = path.join(sessionsDir, 'one');
    const outputPath = path.join(sessionsDir, 'record.mp4');
    const { store, finishLive, forceCleanupLive, recoverOne } = screenRecordingDurableResource;
    const resourcePath = store.resolvePath(sessionDir);
    const mediaUri = 'file://media/video';
    let libraryPresent = true;
    let stagingPresent = false;
    let localWriteFails = false;
    const stop = vi.fn(async () => success());
    const complete = vi.fn(async () => {
      expect(fs.readFileSync(outputPath, 'utf8')).toBe('recording');
      return {};
    });
    const operations = createHarmonyScreenRecordingOperations({
      host: harmonyHost({
        stop,
        complete,
        prepare: async () => fs.rmSync(outputPath, { force: true }),
        findMedia: async () => (libraryPresent ? mediaUri : undefined),
        stageMedia: async () => {
          stagingPresent = libraryPresent;
          return stagingPresent;
        },
        stagedFileSize: async () => (stagingPresent ? 9 : undefined),
        pull: async () => {
          expect(stagingPresent).toBe(true);
          fs.writeFileSync(outputPath, 'recording');
          return { stdout: '', stderr: '', exitCode: localWriteFails ? 1 : 0 };
        },
        remove: async () => {
          if (source === 'staging' && complete.mock.calls.length === 1) return false;
          stagingPresent = false;
          return true;
        },
        removeMedia: async () => {
          if (source === 'library' && complete.mock.calls.length === 1) return false;
          libraryPresent = false;
          return true;
        },
      }),
      device,
      owner: localRuntimeOwner('harmonyos'),
      signal: new AbortController().signal,
    });
    const started = await operations.screenRecordingStart(input({ outputPath }));
    const active = { handle: started.pendingHandle.transfer(), envelope: started.envelope };
    store.write(resourcePath, active.envelope);
    const binding = {
      address: 'one',
      sessionDir,
      read: () => active,
      readCurrent: () => active,
      assertAdoptable: () => {},
      canPersist: () => true,
      adopt: () => {},
      clear: () => 'cleared' as const,
    };
    const recover = () =>
      recoverOne(
        {
          sessionsDir,
          scope: {
            signal: new AbortController().signal,
            diagnostics: { emit: () => {} },
            progress: { report: () => {} },
          },
          acquireControl: async () => ({
            reattach: (envelope) => operations.screenRecordingReattach({ envelope }),
            cleanup: (envelope) => operations.screenRecordingCleanup({ envelope }),
            [Symbol.asyncDispose]: async () => {},
          }),
          onDiagnostic: () => {},
        },
        resourcePath,
      );

    await expect(finishLive({ binding, intent: 'capture' })).rejects.toMatchObject({
      details: { reason: 'cleanup-unconfirmed' },
    });
    if (lostExport === 'permission denied') fs.chmodSync(outputPath, 0);
    else if (lostExport === 'missing') fs.unlinkSync(outputPath);
    else fs.writeFileSync(outputPath, 'unreadable');
    await expect(forceCleanupLive({ binding })).rejects.toMatchObject({
      details: { reason: 'cleanup-unconfirmed' },
    });

    if (source === 'library') {
      libraryPresent = false;
      await expect(recover()).resolves.toBe('retained');
      expect(store.read(resourcePath)).toMatchObject({
        status: 'decoded',
        envelope: {
          lifecycle: 'open',
          metadata: {
            cleanupPendingReason: 'manual-recovery-required',
            completion: { outPath: outputPath },
          },
        },
      });
      libraryPresent = true;
    }

    localWriteFails = true;
    await expect(recover()).resolves.toBe('retained');
    expect(store.read(resourcePath)).toMatchObject({
      status: 'decoded',
      envelope: {
        lifecycle: 'open',
        metadata: {
          harmonyStoppedFile: active.envelope.descriptor.body.fileName,
          completion: null,
        },
      },
    });
    expect(libraryPresent).toBe(source === 'library');
    expect(stagingPresent).toBe(source === 'staging');

    localWriteFails = false;
    await expect(recover()).resolves.toBe('recovered');
    expect(store.read(resourcePath)).toMatchObject({
      status: 'decoded',
      envelope: {
        lifecycle: 'completed',
        metadata: {
          completion: { outPath: outputPath, nativePathDisposition: 'retired' },
          harmonyStagingRemoved: true,
          harmonyMediaRemoved: true,
        },
      },
    });
    expect(fs.readFileSync(outputPath, 'utf8')).toBe('recording');
    expect(stop).toHaveBeenCalledOnce();
    expect(complete).toHaveBeenCalledTimes(2);
    expect(libraryPresent).toBe(false);
    expect(stagingPresent).toBe(false);
  },
);
