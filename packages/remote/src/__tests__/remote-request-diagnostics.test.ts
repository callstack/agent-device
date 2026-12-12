import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { normalizeError, throwDaemonError, type DaemonError } from '@agent-device/kernel/errors';
import { localizeRemoteDaemonError } from '../remote-request-diagnostics.ts';
import {
  closeLoopbackServer,
  listenOnLoopback,
  mkdtempForTestSync,
  skipWhenLoopbackUnavailable,
} from '@agent-device/test-kit';
import { DAEMON_HTTP_LEASE_HEADER } from '@agent-device/contracts/daemon-http';

const DAEMON_LOG_PATH = '/Users/daemon-host/.agent-device/sessions/default/requests/abc123.ndjson';
const RECORD = '{"phase":"request_failed","data":{"error":"no element"}}\n';

function remoteError(): DaemonError {
  return {
    code: 'COMMAND_FAILED',
    message: 'wait timed out',
    logPath: DAEMON_LOG_PATH,
    diagnosticsRecord: { session: 'cwd:9f1:default', requestId: 'abc123' },
  };
}

/** Serves the record for any diagnostics request, or fails every request. */
async function withRecordServer(
  behavior: 'serve' | 'reject',
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const requestTargets: string[] = [];
  const server = http.createServer((req, res) => {
    requestTargets.push(req.url ?? '');
    if (behavior === 'reject') {
      res.statusCode = 404;
      res.end('Not found');
      return;
    }
    res.statusCode = 200;
    res.setHeader('content-type', 'application/x-ndjson');
    res.end(RECORD);
  });
  try {
    const port = await listenOnLoopback(server);
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await closeLoopbackServer(server);
  }
  if (behavior === 'serve') {
    assert.deepEqual(requestTargets, ['/sessions/cwd%3A9f1%3Adefault/requests/abc123/diagnostics']);
  }
}

test('a fetched remote record replaces the daemon-host path with a caller-local one', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;

  const stateDir = mkdtempForTestSync('agent-device-remote-diagnostics-');
  try {
    await withRecordServer('serve', async (baseUrl) => {
      const localized = await localizeRemoteDaemonError(remoteError(), {
        endpoint: { baseUrl, token: 'daemon-secret' },
        stateDir,
      });
      const expectedPath = path.join(
        stateDir,
        'remote-diagnostics',
        'cwd_9f1_default',
        'requests',
        'abc123.ndjson',
      );
      assert.equal(localized.logPath, expectedPath);
      assert.equal(fs.readFileSync(expectedPath, 'utf8'), RECORD);
      assert.equal(localized.logPathUnavailable, undefined);
      assert.equal(
        JSON.stringify(localized).includes(DAEMON_LOG_PATH),
        false,
        'nothing on the localized error may carry the daemon-host path',
      );

      // The rendered and JSON-rendered views must never name the daemon's path.
      const normalized = normalizeError(
        (() => {
          try {
            throwDaemonError(localized);
          } catch (error) {
            return error;
          }
        })(),
      );
      assert.equal(normalized.logPath, expectedPath);
      assert.notEqual(normalized.logPath, DAEMON_LOG_PATH);
    });
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('an unreachable record leaves no path and names the daemon and request instead', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;

  const stateDir = mkdtempForTestSync('agent-device-remote-diagnostics-');
  try {
    await withRecordServer('reject', async (baseUrl) => {
      const localized = await localizeRemoteDaemonError(remoteError(), {
        endpoint: { baseUrl, token: 'daemon-secret' },
        stateDir,
      });
      assert.equal(localized.logPath, undefined);
      assert.equal(
        localized.logPathUnavailable,
        `remote daemon ${baseUrl}, request abc123: HTTP 404`,
      );
      assert.equal(JSON.stringify(localized).includes(DAEMON_LOG_PATH), false);
      assert.equal(
        fs.existsSync(path.join(stateDir, 'remote-diagnostics', 'cwd_9f1_default')),
        true,
        'the destination directory is created, but no partial record is left behind',
      );
      assert.equal(
        fs.existsSync(
          path.join(stateDir, 'remote-diagnostics', 'cwd_9f1_default', 'requests', 'abc123.ndjson'),
        ),
        false,
      );
    });
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test('a timed-out diagnostics fetch closes its sink and removes the record before returning', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;

  const stateDir = mkdtempForTestSync('remote-diagnostics-timeout-');
  const destination = path.join(
    stateDir,
    'remote-diagnostics',
    'cwd_9f1_default',
    'requests',
    'abc123.ndjson',
  );
  const server = http.createServer((_request, response) => {
    response.writeHead(200);
    response.write(RECORD);
  });
  const opened = deferred<fs.WriteStream>();
  const createWriteStream = fs.createWriteStream;
  const open = vi.spyOn(fs, 'createWriteStream').mockImplementation((...args) => {
    const sink = createWriteStream(...args);
    sink.once('open', () => opened.resolve(sink));
    return sink;
  });
  const removing = deferred<void>();
  const allowRemoval = deferred<void>();
  const rm = fs.promises.rm;
  const removal = vi.spyOn(fs.promises, 'rm').mockImplementation(async (...args) => {
    if (args[0] === destination) {
      removing.resolve();
      await allowRemoval.promise;
    }
    return rm(...args);
  });
  try {
    const port = await listenOnLoopback(server);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let reported = false;
    const diagnostic = localizeRemoteDaemonError(remoteError(), {
      endpoint: { baseUrl: `http://127.0.0.1:${port}`, token: 'daemon-secret' },
      stateDir,
    }).then((value) => {
      reported = true;
      return value;
    });
    const sink = await opened.promise;
    await vi.advanceTimersByTimeAsync(10_000);
    await removing.promise;
    assert.equal(reported, false);
    assert.equal(sink.closed, true);
    allowRemoval.resolve();
    const result = await diagnostic;
    assert.equal(result.logPath, undefined);
    assert.match(result.logPathUnavailable ?? '', /fetch timed out/);
    assert.equal(fs.existsSync(destination), false);
  } finally {
    allowRemoval.resolve();
    vi.useRealTimers();
    removal.mockRestore();
    open.mockRestore();
    await closeLoopbackServer(server);
  }
});

/**
 * A remote caller of the unreadable-record refusal: the record the daemon serves names the blocking
 * record by its two names, so the refusal is actionable there, and the copy lands in the caller's
 * own state dir with no daemon-host path in it — including no path to the blocking record.
 */
const START_PREFLIGHT_RECORD =
  '{"level":"warn","phase":"app_log_start_preflight_record_unreattachable",' +
  '"data":{"sessionDirectory":"legacy-run-7","fileName":"app-log.resource.json",' +
  '"reason":"descriptor-invalid"}}\n';

test('an unreadable-record refusal reaches a remote caller as names, never as a path', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;

  const stateDir = mkdtempForTestSync('remote-unreadable-record-');
  const server = http.createServer((_req, res) => {
    res.statusCode = 200;
    res.setHeader('content-type', 'application/x-ndjson');
    res.end(START_PREFLIGHT_RECORD);
  });
  try {
    const port = await listenOnLoopback(server);
    const localized = await localizeRemoteDaemonError(unreadableRecordRefusal(), {
      endpoint: { baseUrl: `http://127.0.0.1:${port}`, token: 'daemon-secret' },
      stateDir,
    });

    assert.equal(localized.details?.sessionDirectory, 'legacy-run-7');
    assert.equal(localized.details?.fileName, 'app-log.resource.json');
    assert.equal(localized.logPath?.startsWith(stateDir), true);
    const fetched = fs.readFileSync(localized.logPath!, 'utf8');
    assert.match(fetched, /"sessionDirectory":"legacy-run-7"/);
    for (const answer of [JSON.stringify(localized), fetched]) {
      assert.equal(answer.includes(DAEMON_LOG_PATH), false);
      assert.equal(answer.includes('/Users/daemon-host/'), false);
    }
  } finally {
    await closeLoopbackServer(server);
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

function unreadableRecordRefusal(): DaemonError {
  return {
    code: 'COMMAND_FAILED',
    message: 'An app-log recovery record is unreattachable: Unexpected end of JSON input',
    hint: 'Retain the corrupt or future-version app-log manifest "app-log.resource.json" of session directory "legacy-run-7" for manual recovery; no replacement capture is safe.',
    logPath: DAEMON_LOG_PATH,
    diagnosticsRecord: { session: 'cwd:9f1:default', requestId: 'abc123' },
    retriable: false,
    details: {
      reason: 'descriptor-invalid',
      sessionDirectory: 'legacy-run-7',
      fileName: 'app-log.resource.json',
    },
  };
}

test('a daemon that names no record still never surfaces its own path', async () => {
  const stateDir = mkdtempForTestSync('agent-device-remote-diagnostics-');
  try {
    const { diagnosticsRecord: _ref, ...withoutRef } = remoteError();
    const localized = await localizeRemoteDaemonError(withoutRef, {
      endpoint: { baseUrl: 'https://remote.example.test', token: 'daemon-secret' },
      stateDir,
      requestId: 'abc123',
    });
    assert.equal(localized.logPath, undefined);
    assert.equal(
      localized.logPathUnavailable,
      'remote daemon https://remote.example.test, request abc123: the daemon named no diagnostics record',
    );
    assert.equal(JSON.stringify(localized).includes(DAEMON_LOG_PATH), false);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('the record fetch names the held lease and sends no lease header without one', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;

  const stateDir = mkdtempForTestSync('agent-device-remote-diagnostics-');
  const leaseHeaders: unknown[] = [];
  const server = http.createServer((req, res) => {
    leaseHeaders.push(req.headers[DAEMON_HTTP_LEASE_HEADER]);
    res.statusCode = 200;
    res.end(RECORD);
  });
  try {
    const port = await listenOnLoopback(server);
    const baseUrl = `http://127.0.0.1:${port}`;
    const leased = await localizeRemoteDaemonError(remoteError(), {
      endpoint: { baseUrl, token: 'daemon-secret', leaseId: 'lease-1' },
      stateDir,
    });
    const unleased = await localizeRemoteDaemonError(remoteError(), {
      endpoint: { baseUrl, token: 'daemon-secret' },
      stateDir,
    });
    assert.equal(typeof leased.logPath, 'string');
    assert.equal(typeof unleased.logPath, 'string');
    assert.deepEqual(leaseHeaders, ['lease-1', undefined]);
  } finally {
    await closeLoopbackServer(server);
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

for (const session of ['.', '..']) {
  test(`invalid remote session ${session} cannot write or remove outside records`, async (t) => {
    if (await skipWhenLoopbackUnavailable(t)) return;

    const stateDir = mkdtempForTestSync('remote-diagnostics-contained-');
    const outside = path.join(
      stateDir,
      ...(session === '.' ? ['remote-diagnostics'] : []),
      'requests',
      'abc123.ndjson',
    );
    fs.mkdirSync(path.dirname(outside), { recursive: true });
    fs.writeFileSync(outside, 'sentinel');
    let requests = 0;
    const server = http.createServer((_req, res) => {
      requests += 1;
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.end(RECORD);
    });
    try {
      const port = await listenOnLoopback(server);
      const localized = await localizeRemoteDaemonError(
        { ...remoteError(), diagnosticsRecord: { session, requestId: 'abc123' } },
        { endpoint: { baseUrl: `http://127.0.0.1:${port}`, token: 'secret' }, stateDir },
      );
      assert.equal(fs.readFileSync(outside, 'utf8'), 'sentinel');
      assert.equal(localized.logPath, undefined);
      assert.equal(typeof localized.logPathUnavailable, 'string');
      assert.equal(requests, 0);
    } finally {
      await closeLoopbackServer(server);
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
}
