import fs from 'node:fs';
import { once } from 'node:events';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import { gunzipSync } from 'node:zlib';
import { expect, test, vi } from 'vitest';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { AppError, isRequestCanceledError, normalizeError } from '@agent-device/kernel/errors';
import { createRuntimeStateHandle } from '@agent-device/host-kit/runtime-slots';
import * as command from '@agent-device/host-kit/command';
import {
  captureDiagnosticTraceWriter,
  withDiagnosticsScope,
} from '@agent-device/host-kit/diagnostics';
import { makeIosSession } from '../__tests__/support/session-factories.ts';
import { makeSessionStore } from '../__tests__/support/store-factory.ts';
import {
  cleanupDownloadableArtifact,
  leaseVerifier,
  listDownloadableArtifacts,
  openDownloadableArtifact,
  reserveFileOutput,
  settleCommittedFileOutputs,
  trackUploadedArtifact,
  prepareUploadedArtifact,
  cleanupUploadedArtifact,
  type OpenedDownloadableArtifact,
} from './artifact-tracking.ts';
import { requestTraceDiagnostics } from '../server/request-execution-scope.ts';
import { trackTestArtifact } from '../__tests__/support/track-test-artifact.ts';

test.each(['expiry', 'restart'] as const)(
  'reserved outputs are absent from inventory until commit and stop serving after %s',
  async (end) => {
    const runtime = createRuntimeStateHandle();
    const restarted = createRuntimeStateHandle();
    vi.useFakeTimers();
    try {
      await runtime.run(async () => {
        const producer = {
          lifetimeId: 'capture-lifetime',
          tenantId: 'tenant-a',
          leaseVerifier: null,
        };
        const reader = { tenantId: 'tenant-a' };
        const pending = reserveFileOutput('screenshot', 'pending.png', producer);
        const ready = reserveFileOutput('screenshot', 'ready.png', producer);
        fs.writeFileSync(ready.path, 'finished frame');
        expect(await listDownloadableArtifacts(reader, {})).toEqual([]);
        const artifact = ready.commit({ field: 'path', fileName: 'ready.png' });
        const id = artifact.artifactId;
        expect(await listDownloadableArtifacts(reader, {})).toEqual([]);
        await expect(openDownloadableArtifact(id, reader, {})).rejects.toMatchObject({
          details: { reason: 'RESOURCE_EXPIRED' },
        });
        settleCommittedFileOutputs([artifact], true);
        expect(await listDownloadableArtifacts(reader, {})).toMatchObject([{ id }]);

        if (end === 'expiry') {
          vi.advanceTimersByTime(15 * 60 * 1000);
          pending.discard();
        } else {
          runtime.dispose();
        }
        expect(fs.existsSync(path.dirname(pending.path))).toBe(false);
        expect(fs.existsSync(path.dirname(ready.path))).toBe(false);
        expect(await restarted.run(() => listDownloadableArtifacts(reader, {}))).toEqual([]);
        await expect(
          (end === 'restart' ? restarted : runtime).run(() =>
            openDownloadableArtifact(id, reader, {}),
          ),
        ).rejects.toMatchObject({
          code: 'COMMAND_FAILED',
          details: { reason: 'RESOURCE_EXPIRED' },
        });
      });
    } finally {
      runtime.dispose();
      restarted.dispose();
      vi.useRealTimers();
    }
  },
);

test('a committed output refuses a replacement and leaves the replacement file alone', async () => {
  const runtime = createRuntimeStateHandle();
  const reservation = runtime.run(() =>
    reserveFileOutput('screenshot', 'frame.png', {
      lifetimeId: 'capture-lifetime',
      tenantId: undefined,
      leaseVerifier: null,
    }),
  );
  try {
    fs.writeFileSync(reservation.path, 'first frame');
    const id = runtime.run(() => {
      const artifact = reservation.commit({ field: 'path' });
      settleCommittedFileOutputs([artifact], true);
      return artifact.artifactId;
    });
    const replacement = path.join(path.dirname(reservation.path), 'next.png');
    fs.writeFileSync(replacement, 'next frame');
    fs.renameSync(replacement, reservation.path);

    await expect(runtime.run(() => openDownloadableArtifact(id, {}, {}))).rejects.toMatchObject({
      code: 'COMMAND_FAILED',
      details: { reason: 'RESOURCE_EXPIRED' },
    });
    expect(fs.readFileSync(reservation.path, 'utf8')).toBe('next frame');
  } finally {
    runtime.dispose();
    fs.rmSync(path.dirname(reservation.path), { recursive: true, force: true });
  }
});

test('an unleased caller-owned trace accepts runner output after the request until the trace stops', async () => {
  const store = makeSessionStore('agent-device-runner-trace-scope-');
  const tracePath = path.join(store.ensureSessionDir('default'), 'active-runner.trace');
  const ref = store.publish(
    'default',
    makeIosSession('default', {
      trace: {
        outPath: tracePath,
        startedAt: Date.now(),
        owner: { tenantId: undefined, leaseVerifier: null },
      },
    }),
  );
  const req = { token: 'test-token', session: 'default', command: 'snapshot', positionals: [] };
  const write = await withDiagnosticsScope(requestTraceDiagnostics(req, ref, store), () => {
    const writer = captureDiagnosticTraceWriter('runner');
    writer?.('from the producing request\n');
    return writer;
  });
  write?.('while the trace is still active\n');
  store.update(ref, { trace: undefined });
  write?.('after the trace stopped\n');

  expect(fs.readFileSync(tracePath, 'utf8')).toBe(
    'from the producing request\nwhile the trace is still active\n',
  );
});

test("another tenant's request on a shared unleased session gets no trace writer", () => {
  const store = makeSessionStore('agent-device-trace-tenant-scope-');
  const ref = store.publish(
    'default',
    makeIosSession('default', {
      trace: {
        outPath: path.join(store.ensureSessionDir('default'), 'tenant-a.trace'),
        startedAt: Date.now(),
        owner: { tenantId: 'tenant-a', leaseVerifier: null },
      },
    }),
  );
  const request = (tenant: string) => ({
    token: 'test-token',
    session: 'default',
    command: 'snapshot',
    positionals: [],
    meta: { tenantId: tenant },
  });
  expect(requestTraceDiagnostics(request('tenant-a'), ref, store).traceLogPath).toBeDefined();
  expect(requestTraceDiagnostics(request('tenant-b'), ref, store).traceLogPath).toBeUndefined();
});

test.each(['cleanup', 'expiry'] as const)(
  '%s aborts an inventory-only archive and removes its source after tar settles',
  async (trigger) => {
    const root = mkdtempForTestSync('fu-art-inventory-expiry-');
    const artifactPath = path.join(root, 'capture.trace');
    fs.mkdirSync(artifactPath);
    fs.writeFileSync(path.join(artifactPath, 'payload'), 'pending inventory archive');
    const runtime = createRuntimeStateHandle();
    const { promise: started, resolve: start } = Promise.withResolvers<void>();
    const { promise: stopped, resolve: finish } = Promise.withResolvers<void>();
    let archivePath = '';
    let signal: AbortSignal | undefined;
    const runCmd = command.runCmd;
    const archive = vi.spyOn(command, 'runCmd').mockImplementationOnce(async (...args) => {
      archivePath = String(args[1]?.[1]);
      signal = args[2]?.signal;
      fs.writeFileSync(archivePath, 'partial tar output');
      start();
      await stopped;
      return await runCmd(...args);
    });
    let listing: ReturnType<typeof listDownloadableArtifacts> | undefined;
    try {
      // The expiry delay is read from the clock twice; a still clock keeps it exactly 15 minutes.
      const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
      const timers = vi.spyOn(globalThis, 'setTimeout');
      let id: string;
      let expire: (() => void) | undefined;
      try {
        id = runtime.run(() => trackTestArtifact({ artifactPath, artifactType: 'trace-log' }));
        expire = timers.mock.calls.find(([, delay]) => delay === 15 * 60 * 1000)?.[0];
      } finally {
        timers.mockRestore();
        now.mockRestore();
      }
      listing = runtime.run(() => listDownloadableArtifacts({}, process.env));
      await started;
      expect(fs.existsSync(archivePath)).toBe(true);
      if (trigger === 'expiry') {
        expect(expire).toBeTypeOf('function');
        runtime.run(() => expire!());
      } else {
        runtime.run(() => cleanupDownloadableArtifact(id));
      }
      expect(signal?.aborted).toBe(true);
      expect(signal?.reason).toMatchObject({
        code: 'COMMAND_FAILED',
        details: { reason: 'RESOURCE_EXPIRED' },
      });
      expect(fs.existsSync(artifactPath)).toBe(true);
      expect(fs.existsSync(archivePath)).toBe(true);
      finish();
      expect(await listing).toEqual([]);
      expect(fs.existsSync(artifactPath)).toBe(false);
      expect(fs.existsSync(path.dirname(archivePath))).toBe(false);
      expect(archive).toHaveBeenCalledTimes(1);
    } finally {
      finish();
      if (listing) await listing;
      runtime.dispose();
      archive.mockRestore();
    }
  },
);

test('a missing cached directory archive is rebuilt from the live source', async () => {
  const root = mkdtempForTestSync('fu-art-cache-rebuild-');
  const artifactPath = path.join(root, 'capture.trace');
  const expected = Buffer.from('live source after cached archive disappears');
  fs.mkdirSync(artifactPath);
  fs.writeFileSync(path.join(artifactPath, 'payload'), expected);
  const runtime = createRuntimeStateHandle();
  const downloads: OpenedDownloadableArtifact[] = [];
  try {
    const id = runtime.run(() => trackTestArtifact({ artifactPath, artifactType: 'trace-log' }));
    const first = await runtime.run(() => openDownloadableArtifact(id, {}, process.env));
    downloads.push(first);
    expect(gunzipSync(await buffer(first.stream)).includes(expected)).toBe(true);
    await closed(first.stream);
    first.release();
    const oldArchive = String(first.stream.path);
    fs.unlinkSync(oldArchive);
    expect(fs.existsSync(artifactPath)).toBe(true);
    const second = await runtime.run(() => openDownloadableArtifact(id, {}, process.env));
    downloads.push(second);
    expect(gunzipSync(await buffer(second.stream)).includes(expected)).toBe(true);
    await closed(second.stream);
    second.release();
    expect(String(second.stream.path)).not.toBe(oldArchive);
    expect(fs.existsSync(path.dirname(oldArchive))).toBe(false);
    runtime.run(() => cleanupDownloadableArtifact(id));
    expect(fs.existsSync(artifactPath)).toBe(false);
    expect(fs.existsSync(path.dirname(String(second.stream.path)))).toBe(false);
  } finally {
    for (const download of downloads) {
      download.stream.destroy();
      await closed(download.stream);
      download.release();
    }
    runtime.dispose();
  }
});

test('cancelling the archive builder preserves a second download waiting for its full archive', async () => {
  const root = mkdtempForTestSync('fu-art-shared-build-');
  const artifactPath = path.join(root, 'capture.trace');
  fs.mkdirSync(artifactPath);
  const expected = 'complete shared capture payload\n'.repeat(4096);
  fs.writeFileSync(path.join(artifactPath, 'payload'), expected);
  const runtime = createRuntimeStateHandle();
  const { promise: blocked, resolve: continueArchive } = Promise.withResolvers<void>();
  const { promise: started, resolve: archiveStarted } = Promise.withResolvers<void>();
  const runCmd = command.runCmd;
  const archive = vi.spyOn(command, 'runCmd').mockImplementationOnce(async (...args) => {
    archiveStarted();
    await blocked;
    return await runCmd(...args);
  });
  const timers = vi.spyOn(globalThis, 'setTimeout');
  const openings: Array<Promise<OpenedDownloadableArtifact>> = [];
  try {
    const id = runtime.run(() => trackTestArtifact({ artifactPath, artifactType: 'trace-log' }));
    const timerIndex = timers.mock.calls.length;
    const first = runtime.run(() => openDownloadableArtifact(id, {}, process.env));
    openings.push(first);
    void first.catch(() => {});
    const cancelFirst = timers.mock.calls[timerIndex]![0];
    await started;
    const second = runtime.run(() => openDownloadableArtifact(id, {}, process.env));
    openings.push(second);
    void second.catch(() => {});
    runtime.run(cancelFirst);
    continueArchive();
    const download = await second;
    const closed = once(download.stream, 'close');
    const bytes = await buffer(download.stream);
    await closed;
    download.release();
    expect(bytes).toHaveLength(download.sizeBytes);
    expect(gunzipSync(bytes).includes(Buffer.from(expected))).toBe(true);
    await expect(first).rejects.toMatchObject({ details: { reason: 'RESOURCE_EXPIRED' } });
    expect(archive).toHaveBeenCalledTimes(1);
    runtime.run(() => cleanupDownloadableArtifact(id));
    expect(fs.existsSync(artifactPath)).toBe(false);
    expect(fs.existsSync(path.dirname(String(download.stream.path)))).toBe(false);
  } finally {
    continueArchive();
    const results = await Promise.allSettled(openings);
    for (const result of results) {
      if (result.status !== 'fulfilled') continue;
      const download = result.value;
      if (!download.stream.closed) {
        const closed = once(download.stream, 'close');
        download.stream.destroy();
        await closed;
      }
      download.release();
    }
    runtime.dispose();
    timers.mockRestore();
    archive.mockRestore();
  }
});

test.each(['deadline-aborted', 'late-aborted'] as const)(
  'a live artifact starts a fresh archive while a %s build is settling',
  async (failure) => {
    const root = mkdtempForTestSync('fu-art-retry-build-');
    const artifactPath = path.join(root, 'capture.trace');
    fs.mkdirSync(artifactPath);
    const expected = Buffer.from('fresh archive payload');
    fs.writeFileSync(path.join(artifactPath, 'payload'), expected);
    const runtime = createRuntimeStateHandle();
    const { promise: settling, resolve: finishAborted } = Promise.withResolvers<void>();
    const { promise: cancelled, resolve: aborted } = Promise.withResolvers<void>();
    const { promise: succeeded, resolve: tarSucceeded } = Promise.withResolvers<void>();
    const { promise: started, resolve: tarStarted } = Promise.withResolvers<void>();
    let firstArchiveDir = '';
    const runCmd = command.runCmd;
    const archive = vi.spyOn(command, 'runCmd').mockImplementationOnce(async (...args) => {
      firstArchiveDir = path.dirname(String(args[1]?.[1]));
      args[2]?.signal?.addEventListener('abort', () => aborted(), { once: true });
      tarStarted();
      if (failure === 'late-aborted') {
        const result = await runCmd(...args);
        tarSucceeded();
        await settling;
        return result;
      }
      await settling;
      return await runCmd(...args);
    });
    const openings: Array<Promise<OpenedDownloadableArtifact>> = [];
    try {
      const id = runtime.run(() => trackTestArtifact({ artifactPath, artifactType: 'trace-log' }));
      const timers = vi.spyOn(globalThis, 'setTimeout');
      const first = runtime.run(() => openDownloadableArtifact(id, {}, process.env));
      openings.push(first);
      void first.catch(() => {});
      const deadline = timers.mock.calls.find(([, delay]) => delay === 15 * 60 * 1000)?.[0];
      timers.mockRestore();
      // The packer loads on demand, so tar starts a tick after the open; the deadline fires once it runs.
      await started;
      if (failure === 'late-aborted') await succeeded;
      expect(deadline).toBeTypeOf('function');
      runtime.run(() => deadline!());
      await cancelled;
      const second = runtime.run(() => openDownloadableArtifact(id, {}, process.env));
      openings.push(second);
      void second.catch(() => {});
      finishAborted();
      await expect(first).rejects.toMatchObject({ details: { reason: 'RESOURCE_EXPIRED' } });
      expect(fs.existsSync(firstArchiveDir)).toBe(false);
      const download = await second;
      const closed = once(download.stream, 'close');
      const bytes = await buffer(download.stream);
      await closed;
      download.release();
      expect(gunzipSync(bytes).includes(expected)).toBe(true);
      expect(archive).toHaveBeenCalledTimes(2);
      if (failure === 'late-aborted') runtime.dispose();
      else runtime.run(() => cleanupDownloadableArtifact(id));
      expect(fs.existsSync(artifactPath)).toBe(false);
      expect(fs.existsSync(path.dirname(String(download.stream.path)))).toBe(false);
    } finally {
      finishAborted();
      for (const result of await Promise.allSettled(openings)) {
        if (result.status !== 'fulfilled') continue;
        const download = result.value;
        if (!download.stream.closed) {
          const closed = once(download.stream, 'close');
          download.stream.destroy();
          await closed;
        }
        download.release();
      }
      runtime.dispose();
      archive.mockRestore();
    }
  },
);

test.each(['before opening', 'while archiving'] as const)(
  'caller cancellation %s has a typed reason without forwarding caller data',
  async (phase) => {
    const root = mkdtempForTestSync('fu-art-client-cancel-');
    const artifactPath = path.join(root, 'capture.trace');
    fs.mkdirSync(artifactPath);
    fs.writeFileSync(path.join(artifactPath, 'payload'), 'cancelled payload');
    const runtime = createRuntimeStateHandle();
    const archive = vi.spyOn(command, 'runCmd').mockImplementationOnce(async (...args) => {
      const signal = args[2]!.signal!;
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      throw new Error('aborted tar cannot complete');
    });
    const caller = new AbortController();
    const reason = new AppError('COMMAND_FAILED', 'private caller cancellation data', {
      reason: 'RESOURCE_EXPIRED',
    });
    let opening: Promise<OpenedDownloadableArtifact> | undefined;
    try {
      const id = runtime.run(() => trackTestArtifact({ artifactPath, artifactType: 'trace-log' }));
      if (phase === 'before opening') caller.abort(reason);
      opening = runtime.run(() => openDownloadableArtifact(id, {}, process.env, caller.signal));
      void opening.catch(() => {});
      if (phase === 'while archiving') caller.abort(reason);
      const error = await opening.catch((error: unknown) => error);
      expect(isRequestCanceledError(error)).toBe(true);
      const normalized = normalizeError(error);
      expect(normalized).toMatchObject({
        code: 'COMMAND_FAILED',
        message: 'request canceled',
        details: { reason: 'request_canceled' },
      });
      expect(JSON.stringify(normalized)).not.toContain('private caller cancellation data');
      expect(JSON.stringify(normalized)).not.toContain('RESOURCE_EXPIRED');
      expect(fs.existsSync(artifactPath)).toBe(true);
      runtime.run(() => cleanupDownloadableArtifact(id));
      expect(fs.existsSync(artifactPath)).toBe(false);
    } finally {
      caller.abort();
      if (opening) await Promise.allSettled([opening]);
      runtime.dispose();
      archive.mockRestore();
    }
  },
);

test('disposing every archive waiter aborts the shared build and removes its temporary directory', async () => {
  const root = mkdtempForTestSync('fu-art-cancel-all-');
  const artifactPath = path.join(root, 'capture.trace');
  fs.mkdirSync(artifactPath);
  fs.writeFileSync(path.join(artifactPath, 'payload'), 'cancelled archive payload');
  const runtime = createRuntimeStateHandle();
  const { promise: blocked, resolve: continueArchive } = Promise.withResolvers<void>();
  const { promise: started, resolve: archiveStarted } = Promise.withResolvers<void>();
  let archiveDir = '';
  let archiveSignal: AbortSignal | undefined;
  const runCmd = command.runCmd;
  const archive = vi.spyOn(command, 'runCmd').mockImplementationOnce(async (...args) => {
    archiveDir = path.dirname(String(args[1]?.[1]));
    archiveSignal = args[2]?.signal;
    archiveStarted();
    await blocked;
    return await runCmd(...args);
  });
  const openings: Array<Promise<OpenedDownloadableArtifact>> = [];
  try {
    const id = runtime.run(() => trackTestArtifact({ artifactPath, artifactType: 'trace-log' }));
    openings.push(runtime.run(() => openDownloadableArtifact(id, {}, process.env)));
    await started;
    openings.push(runtime.run(() => openDownloadableArtifact(id, {}, process.env)));
    for (const opening of openings) void opening.catch(() => {});
    runtime.dispose();
    await aborted(archiveSignal);
    expect(fs.existsSync(artifactPath)).toBe(true);
    expect(fs.existsSync(archiveDir)).toBe(true);
    continueArchive();
    for (const opening of openings) {
      await expect(opening).rejects.toMatchObject({ details: { reason: 'RESOURCE_EXPIRED' } });
    }
    expect(archive).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(artifactPath)).toBe(false);
    expect(fs.existsSync(archiveDir)).toBe(false);
  } finally {
    continueArchive();
    await Promise.allSettled(openings);
    runtime.dispose();
    archive.mockRestore();
  }
});

async function closed(stream: OpenedDownloadableArtifact['stream']): Promise<void> {
  if (!stream.closed) await once(stream, 'close');
}

async function aborted(signal: AbortSignal | undefined): Promise<void> {
  if (!signal) throw new Error('the archive build never received an abort signal');
  if (!signal.aborted) await once(signal, 'abort');
}

/** Spies on `fs.rmSync` and resolves `removal(target)` once that path has been removed. */
function watchRemovals() {
  const rmSync = fs.rmSync;
  const removedPaths = new Set<string>();
  const waiters: Array<{ target: string; resolve: () => void }> = [];
  const spy = vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
    try {
      rmSync(target, options);
    } finally {
      removedPaths.add(String(target));
      for (const waiter of waiters) if (waiter.target === String(target)) waiter.resolve();
    }
  });
  return {
    spy,
    removal: (target: string) =>
      removedPaths.has(target)
        ? Promise.resolve()
        : new Promise<void>((resolve) => waiters.push({ target, resolve })),
  };
}

function holdArtifactReads() {
  const pending: Array<{ file: string; complete: () => void }> = [];
  const pendingWaiters: Array<{ count: number; resolve: () => void }> = [];
  const createReadStream = fs.createReadStream;
  let held = true;
  const spy = vi.spyOn(fs, 'createReadStream').mockImplementation((file, options) =>
    createReadStream(file, {
      ...(typeof options === 'string' ? { encoding: options } : options),
      fs: {
        open: fs.open,
        close: fs.close,
        read(fd, buffer, offset, length, position, callback) {
          fs.read(fd, buffer, offset, length, position, (error, bytesRead, readBuffer) => {
            const complete = () => callback(error, bytesRead, readBuffer);
            if (!held) return complete();
            pending.push({ file: String(file), complete });
            for (const waiter of pendingWaiters) {
              if (pending.length >= waiter.count) waiter.resolve();
            }
          });
        },
      },
    }),
  );
  return {
    pending,
    /** Resolves once `count` reads are held, without polling the read queue. */
    untilPending: (count: number) =>
      pending.length >= count
        ? Promise.resolve()
        : new Promise<void>((resolve) => pendingWaiters.push({ count, resolve })),
    release: () => {
      held = false;
      for (const { complete } of pending.splice(0)) complete();
    },
    restore: () => spy.mockRestore(),
  };
}

test.each(['old-first', 'new-first'] as const)(
  'disposing two deferred registrations cleans their shared source after pending reads close (%s)',
  async (order) => {
    const root = mkdtempForTestSync('fu-art-shared-dispose-');
    const artifactPath = path.join(root, 'capture.trace');
    fs.mkdirSync(artifactPath);
    fs.writeFileSync(path.join(artifactPath, 'payload'), 'shared source marker');
    const runtime = createRuntimeStateHandle();
    const reads = holdArtifactReads();
    const { spy: removed, removal } = watchRemovals();
    const downloads: OpenedDownloadableArtifact[] = [];
    const track = () =>
      runtime.run(() => trackTestArtifact({ artifactPath, artifactType: 'trace-log' }));
    try {
      const firstId = track();
      downloads.push(await runtime.run(() => openDownloadableArtifact(firstId, {}, process.env)));
      runtime.run(() => cleanupDownloadableArtifact(firstId));
      const secondId = track();
      expect(secondId).not.toBe(firstId);
      downloads.push(await runtime.run(() => openDownloadableArtifact(secondId, {}, process.env)));
      runtime.run(() => cleanupDownloadableArtifact(secondId));
      for (const download of downloads) download.stream.resume();
      await reads.untilPending(2);
      expect(reads.pending).toHaveLength(2);
      runtime.dispose();
      expect(fs.existsSync(artifactPath)).toBe(true);
      for (const download of downloads) expect(download.stream.closed).toBe(false);
      const firstToClose = downloads[order === 'old-first' ? 0 : 1]!;
      const pendingIndex = reads.pending.findIndex(
        ({ file }) => file === String(firstToClose.stream.path),
      );
      expect(pendingIndex).toBeGreaterThanOrEqual(0);
      reads.pending.splice(pendingIndex, 1)[0]!.complete();
      await closed(firstToClose.stream);
      expect(downloads.filter(({ stream }) => stream.closed)).toHaveLength(1);
      expect(fs.existsSync(artifactPath)).toBe(true);
      reads.release();
      await removal(artifactPath);
      expect(fs.existsSync(artifactPath)).toBe(false);
      for (const download of downloads) {
        expect(download.stream.closed).toBe(true);
        const archiveDir = path.dirname(String(download.stream.path));
        expect(fs.existsSync(archiveDir)).toBe(false);
        expect(removed.mock.calls.filter(([target]) => target === archiveDir)).toHaveLength(1);
      }
      expect(removed.mock.calls.filter(([target]) => target === artifactPath)).toHaveLength(1);
    } finally {
      reads.release();
      runtime.dispose();
      for (const { stream } of downloads) {
        if (!stream.closed) await once(stream, 'close');
      }
      reads.restore();
      removed.mockRestore();
    }
  },
);

test.each(['expiry-first', 'deadline-first'] as const)(
  'a stalled directory read cleans up after registration expiry and its own deadline (%s)',
  async (order) => {
    const root = mkdtempForTestSync('fu-art-stalled-expiry-');
    const artifactPath = path.join(root, 'capture.trace');
    fs.mkdirSync(artifactPath);
    fs.writeFileSync(path.join(artifactPath, 'payload'), 'stalled source marker');
    const runtime = createRuntimeStateHandle();
    const reads = holdArtifactReads();
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const clearedTimers = vi.spyOn(globalThis, 'clearTimeout');
    const { spy: removed, removal } = watchRemovals();
    let download: OpenedDownloadableArtifact | undefined;
    try {
      const id = runtime.run(() => trackTestArtifact({ artifactPath, artifactType: 'trace-log' }));
      const expire = timers.mock.calls.at(-1)![0];
      const expiryTimer = timers.mock.results.at(-1)!.value;
      const timerIndex = timers.mock.calls.length;
      const opening = runtime.run(() => openDownloadableArtifact(id, {}, process.env));
      const deadline = timers.mock.calls[timerIndex]![0];
      download = await opening;
      const archiveDir = path.dirname(String(download.stream.path));
      download.stream.resume();
      await reads.untilPending(1);
      expect(reads.pending).toHaveLength(1);
      if (order === 'expiry-first') runtime.run(expire);
      expect(download.stream.destroyed).toBe(false);
      expect(fs.existsSync(artifactPath)).toBe(true);
      expect(fs.existsSync(archiveDir)).toBe(true);
      runtime.run(deadline);
      expect(download.signal.aborted).toBe(true);
      expect(download.stream.destroyed).toBe(true);
      expect(download.stream.closed).toBe(false);
      expect(fs.existsSync(artifactPath)).toBe(true);
      reads.release();
      await closed(download.stream);
      if (order === 'deadline-first') {
        expect(fs.existsSync(artifactPath)).toBe(true);
        expect(fs.existsSync(archiveDir)).toBe(true);
        expect(clearedTimers.mock.calls.some(([timer]) => timer === expiryTimer)).toBe(false);
        runtime.run(expire);
      }
      await removal(artifactPath);
      expect(fs.existsSync(artifactPath)).toBe(false);
      expect(download.stream.closed).toBe(true);
      expect(fs.existsSync(archiveDir)).toBe(false);
      for (const target of [artifactPath, archiveDir]) {
        expect(removed.mock.calls.filter(([removedPath]) => removedPath === target)).toHaveLength(
          1,
        );
      }
    } finally {
      reads.release();
      runtime.dispose();
      if (download && !download.stream.closed) await once(download.stream, 'close');
      timers.mockRestore();
      clearedTimers.mockRestore();
      reads.restore();
      removed.mockRestore();
    }
  },
);

test('disposing a runtime removes the temporary files it still tracks', () => {
  const root = mkdtempForTestSync('agent-device-artifact-dispose-');
  const artifactPath = path.join(root, 'artifact.txt');
  const uploadDir = path.join(root, 'upload');
  fs.writeFileSync(artifactPath, 'artifact');
  fs.mkdirSync(uploadDir);
  fs.writeFileSync(path.join(uploadDir, 'payload'), 'payload');
  const runtime = createRuntimeStateHandle();

  runtime.run(() => {
    trackTestArtifact({
      artifactPath,
      artifactType: 'runtime-artifact',
      fileName: 'artifact.txt',
    });
    trackUploadedArtifact({ artifactPath: path.join(uploadDir, 'payload'), tempDir: uploadDir });
  });
  runtime.dispose();

  expect(fs.existsSync(uploadDir)).toBe(false);
  expect(fs.existsSync(artifactPath)).toBe(false);
});

test('another tenant cannot consume an upload that has no tenant', () => {
  const uploadDir = mkdtempForTestSync('agent-device-upload-untenanted-');
  const runtime = createRuntimeStateHandle();
  runtime.run(() => {
    const id = trackUploadedArtifact({
      artifactPath: path.join(uploadDir, 'app'),
      tempDir: uploadDir,
    });
    expect(() => prepareUploadedArtifact(id, 'tenant-b')).toThrow(
      expect.objectContaining({
        code: 'UNAUTHORIZED',
        details: { reason: 'TENANT_OUTPUT_MISMATCH' },
      }),
    );
    expect(prepareUploadedArtifact(id, undefined)).toBe(path.join(uploadDir, 'app'));
  });
  runtime.dispose();
});

test('a tenant stages a bounded number of uploads', () => {
  const root = mkdtempForTestSync('agent-device-upload-cap-');
  const runtime = createRuntimeStateHandle();
  runtime.run(() => {
    const stage = (tenantId: string, index: number) => {
      const tempDir = path.join(root, `${tenantId}-${index}`);
      fs.mkdirSync(tempDir);
      return trackUploadedArtifact({ artifactPath: path.join(tempDir, 'app'), tempDir, tenantId });
    };
    const staged = Array.from({ length: 32 }, (_, index) => stage('tenant-a', index));
    expect(() => stage('tenant-a', 32)).toThrow(
      expect.objectContaining({
        details: expect.objectContaining({ reason: 'UPLOAD_LIMIT_REACHED' }),
      }),
    );
    stage('tenant-b', 0);
    cleanupUploadedArtifact(staged[0]!);
    stage('tenant-a', 33);
  });
  runtime.dispose();
});

test('a file tracked twice for one tenant keeps one id, and another tenant gets its own', () => {
  const root = mkdtempForTestSync('agent-device-artifact-reuse-');
  const artifactPath = path.join(root, 'recording.mp4');
  fs.writeFileSync(artifactPath, 'video');
  const runtime = createRuntimeStateHandle();

  const [first, again, otherTenant] = runtime.run(() => {
    const track = (tenantId: string) =>
      trackTestArtifact({
        artifactPath,
        tenantId,
        artifactType: 'screen-recording',
        fileName: 'recording.mp4',
      });
    return [track('tenant-a'), track('tenant-a'), track('tenant-b')];
  });
  runtime.dispose();

  expect(again).toBe(first);
  expect(otherTenant).not.toBe(first);
});

test.each([
  { first: undefined, second: 'a'.repeat(32) },
  { first: 'a'.repeat(32), second: 'b'.repeat(32) },
])(
  'an id does not serve a later capture written to its path (first lease $first)',
  async ({ first, second }) => {
    const artifactPath = path.join(mkdtempForTestSync('agent-device-artifact-path-'), 'shot.png');
    const runtime = createRuntimeStateHandle();
    const capture = (bytes: string, leaseId: string | undefined) => {
      fs.writeFileSync(artifactPath, bytes);
      return runtime.run(() =>
        trackTestArtifact({
          artifactPath,
          tenantId: 'tenant-a',
          artifactType: 'screenshot',
          ...(leaseId ? { leaseVerifier: leaseVerifier(leaseId) } : {}),
        }),
      );
    };
    const reader = (leaseId: string | undefined) => ({ tenantId: 'tenant-a', leaseId });
    const firstId = capture('first capture', first);
    const secondId = capture('the second capture', second);

    expect(secondId).not.toBe(firstId);
    // The first id named the first capture, which is gone. It never opens the second capture.
    await expect(
      runtime.run(() => openDownloadableArtifact(firstId, reader(first), process.env)),
    ).rejects.toMatchObject({ details: { reason: 'RESOURCE_EXPIRED' } });
    expect(await runtime.run(() => listDownloadableArtifacts(reader(first), process.env))).toEqual(
      [],
    );
    const download = await runtime.run(() =>
      openDownloadableArtifact(secondId, reader(second), process.env),
    );
    expect((await buffer(download.stream)).toString()).toBe('the second capture');
    download.release();
    runtime.dispose();
  },
);

test.each(
  (['old-first', 'new-first'] as const).flatMap((order) =>
    [true, false].map((deleteAfterDownload) => ({ order, deleteAfterDownload })),
  ),
)(
  're-registering a directory during deferred cleanup keeps both downloads alive ($order, deleteAfterDownload=$deleteAfterDownload)',
  async ({ order, deleteAfterDownload }) => {
    const root = mkdtempForTestSync('fu-art-register-');
    const artifactPath = path.join(root, 'capture.trace');
    fs.mkdirSync(artifactPath);
    const payloadPath = path.join(artifactPath, 'payload');
    fs.writeFileSync(payloadPath, 'original capture marker');
    const runtime = createRuntimeStateHandle();
    const downloads: OpenedDownloadableArtifact[] = [];
    const track = (deleteAfterDownload = true) =>
      runtime.run(() =>
        trackTestArtifact({
          artifactPath,
          artifactType: 'trace-log',
          tenantId: 'tenant-a',
          deleteAfterDownload,
        }),
      );
    const open = async (id: string) => {
      const artifact: OpenedDownloadableArtifact = await runtime.run(() =>
        openDownloadableArtifact(id, { tenantId: 'tenant-a' }, process.env),
      );
      downloads.push(artifact);
      return artifact;
    };
    const read = async (download: OpenedDownloadableArtifact, expected: string) => {
      const { stream } = download;
      const closed = once(stream, 'close');
      const bytes = await buffer(stream);
      await closed;
      download.release();
      download.release();
      expect(gunzipSync(bytes).includes(Buffer.from(expected))).toBe(true);
      expect(fs.existsSync(path.dirname(String(stream.path)))).toBe(false);
    };
    try {
      const firstId = track();
      const first = await open(firstId);
      runtime.run(() => cleanupDownloadableArtifact(firstId));
      fs.writeFileSync(payloadPath, 'replacement capture marker');
      const nextId = track(deleteAfterDownload);
      expect(nextId).not.toBe(firstId);
      if (order === 'old-first') {
        await read(first, 'original capture marker');
        expect(fs.existsSync(artifactPath)).toBe(true);
      }
      const next = await open(nextId);
      runtime.run(() => cleanupDownloadableArtifact(nextId));
      await read(next, 'replacement capture marker');
      if (order === 'new-first') {
        expect(fs.existsSync(artifactPath)).toBe(true);
        await read(first, 'original capture marker');
      }
      expect(fs.existsSync(artifactPath)).toBe(!deleteAfterDownload);
    } finally {
      for (const download of downloads) {
        if (!download.stream.closed) {
          const closed = once(download.stream, 'close');
          download.stream.destroy();
          await closed;
        }
        download.release();
      }
      runtime.dispose();
    }
  },
);

test('a file download streams from the descriptor whose identity was checked', async () => {
  const root = mkdtempForTestSync('artifact-descriptor-');
  const source = path.join(root, 'capture.mp4');
  fs.writeFileSync(source, 'recorded-video');
  const id = trackTestArtifact({ artifactPath: source, artifactType: 'screen-recording' });
  const checked = vi.spyOn(fs, 'fstatSync');
  const streams = vi.spyOn(fs, 'createReadStream');
  try {
    const opened = await openDownloadableArtifact(id, {}, process.env);
    try {
      expect(checked.mock.calls[0]?.[0]).toBeTypeOf('number');
      expect(streams).toHaveBeenCalledWith(source, { fd: checked.mock.calls[0]?.[0] });
      expect((await buffer(opened.stream)).toString()).toBe('recorded-video');
    } finally {
      opened.stream.destroy();
      opened.release();
    }
  } finally {
    streams.mockRestore();
    checked.mockRestore();
    cleanupDownloadableArtifact(id);
  }
});
