import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, test, vi } from 'vitest';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { runCompanionTunnelWorker } from './client-companion-tunnel-worker.ts';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((nextResolve) => {
    resolve = nextResolve;
  });
  return { promise, resolve };
}

function waitFor<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timeout: NodeJS.Timeout | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => reject(new Error(`Timed out waiting for ${label}.`)), timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timeout) clearTimeout(timeout);
  });
}

function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

class ControlledWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static created: ControlledWebSocket[] = [];
  readonly sent: Array<string | ArrayBufferLike | Blob | ArrayBufferView> = [];
  readonly closeCalls: Array<{ code: number; reason: string }> = [];
  readonly url: string;
  binaryType: BinaryType = 'blob';
  readyState = ControlledWebSocket.CONNECTING;

  constructor(url: string) {
    super();
    this.url = url;
    ControlledWebSocket.created.push(this);
  }

  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
    this.sent.push(data);
  }

  close(code = 1000, reason = ''): void {
    this.closeCalls.push({ code, reason });
    this.readyState = ControlledWebSocket.CLOSING;
  }

  open(): void {
    this.readyState = ControlledWebSocket.OPEN;
    this.dispatchEvent(new Event('open'));
  }

  emitMessage(data: unknown): void {
    this.dispatchEvent(new MessageEvent('message', { data }));
  }

  emitClose(code = 1000, reason = '', readyState = ControlledWebSocket.CLOSED): void {
    this.readyState = readyState;
    const event = new Event('close');
    Object.defineProperties(event, { code: { value: code }, reason: { value: reason } });
    this.dispatchEvent(event);
  }
}

function controlledWorkerHarness(): {
  socket: (index: number) => Promise<ControlledWebSocket>;
  stop: (bridgeReadyState?: number) => Promise<void>;
} {
  const tempRoot = mkdtempForTestSync('agent-device-companion-interleaving-');
  const statePath = path.join(tempRoot, 'lease.json');
  fs.writeFileSync(statePath, '{}', 'utf8');
  ControlledWebSocket.created = [];
  const waiters = new Map<number, Deferred<ControlledWebSocket>>();
  const socket = (index: number) => {
    const existing = ControlledWebSocket.created[index];
    if (existing) return Promise.resolve(existing);
    let waiter = waiters.get(index);
    if (!waiter) {
      waiter = createDeferred<ControlledWebSocket>();
      waiters.set(index, waiter);
    }
    return waiter.promise;
  };
  class HarnessWebSocket extends ControlledWebSocket {
    constructor(url: string) {
      super(url);
      waiters.get(HarnessWebSocket.created.length - 1)?.resolve(this);
    }
  }
  vi.stubGlobal('WebSocket', HarnessWebSocket as unknown as typeof WebSocket);
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    if (String(input).endsWith('/register')) {
      return new Response(JSON.stringify({ ok: true, data: { ws_url: 'ws://bridge.test' } }), {
        status: 200,
      });
    }
    return new Response(null, { status: 204 });
  });
  const done = runCompanionTunnelWorker(
    {
      serverBaseUrl: 'http://companion.test',
      bearerToken: 'test-token',
      localBaseUrl: 'http://localhost:8081',
      registerPath: '/register',
      bridgeScope: { tenantId: 'tenant', runId: 'run', leaseId: 'lease' },
      statePath,
    },
    { leaseCheckIntervalMs: 60_000, reconnectDelayMs: 60_000 },
  );
  let stopped = false;
  const stop = async (bridgeReadyState = ControlledWebSocket.CLOSED) => {
    if (stopped) return;
    stopped = true;
    fs.rmSync(statePath, { force: true });
    ControlledWebSocket.created[0]?.emitClose(1000, '', bridgeReadyState);
    await waitFor(done, 1_000, 'controlled companion worker stop');
    fs.rmSync(tempRoot, { recursive: true, force: true });
  };
  cleanupTasks.push(stop);
  return { socket, stop };
}

const cleanupTasks: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanupTasks.length > 0) {
    const task = cleanupTasks.pop();
    if (task) await task();
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function bridgeMessages(
  socket: ControlledWebSocket,
): Array<{ type: string; [key: string]: unknown }> {
  return socket.sent.map((message) => JSON.parse(String(message)) as { type: string });
}

test('bridge close retains ownership until one upstream close acknowledgement', async () => {
  const harness = controlledWorkerHarness();
  const bridge = await harness.socket(0);
  bridge.open();
  await nextTurn();
  bridge.emitMessage(JSON.stringify({ type: 'ws-open', streamId: 'close-stream', path: '/' }));
  const upstream = await harness.socket(1);
  upstream.open();
  await nextTurn();
  bridge.emitMessage(
    JSON.stringify({ type: 'ws-close', streamId: 'close-stream', code: 1000, reason: 'done' }),
  );

  await nextTurn();
  assert.deepEqual(upstream.closeCalls, [{ code: 1000, reason: 'done' }]);
  upstream.emitClose(1000, 'done');
  upstream.emitClose(1000, 'duplicate');

  const closes = bridgeMessages(bridge).filter((message) => message.type === 'ws-close');
  assert.equal(closes.length, 1);
  assert.deepEqual(closes[0], {
    type: 'ws-close',
    streamId: 'close-stream',
    code: 1000,
    reason: 'done',
  });
  await harness.stop();
});

test('an upstream close before open sends one failed open result', async () => {
  const harness = controlledWorkerHarness();
  const bridge = await harness.socket(0);
  bridge.open();
  await nextTurn();
  bridge.emitMessage(JSON.stringify({ type: 'ws-open', streamId: 'failed-stream', path: '/' }));
  const upstream = await harness.socket(1);
  upstream.emitClose(1006, 'upstream closed before open');
  await nextTurn();

  const messages = bridgeMessages(bridge);
  const results = messages.filter((message) => message.type === 'ws-open-result');
  assert.equal(results.length, 1);
  assert.equal(results[0]?.success, false);
  assert.equal(results[0]?.streamId, 'failed-stream');
  assert.equal(
    messages.some((message) => message.type === 'ws-close'),
    false,
  );
  await harness.stop();
});

test('a replaced socket closes without signaling or affecting the current stream', async () => {
  const harness = controlledWorkerHarness();
  const bridge = await harness.socket(0);
  bridge.open();
  await nextTurn();
  bridge.emitMessage(JSON.stringify({ type: 'ws-open', streamId: 'same-stream', path: '/first' }));
  const firstUpstream = await harness.socket(1);
  firstUpstream.open();
  await nextTurn();
  assert.deepEqual(
    bridgeMessages(bridge).filter((message) => message.type === 'ws-open-result'),
    [{ type: 'ws-open-result', streamId: 'same-stream', success: true, headers: {} }],
  );
  bridge.emitMessage(JSON.stringify({ type: 'ws-open', streamId: 'same-stream', path: '/second' }));
  const replacementUpstream = await harness.socket(2);

  assert.deepEqual(firstUpstream.closeCalls, [{ code: 1012, reason: 'stream replaced' }]);
  replacementUpstream.open();
  await nextTurn();
  firstUpstream.emitClose(1000, 'late close');
  await nextTurn();
  bridge.emitMessage(
    JSON.stringify({
      type: 'ws-frame',
      streamId: 'same-stream',
      dataBase64: Buffer.from('still current').toString('base64'),
      binary: false,
    }),
  );
  await nextTurn();

  const messages = bridgeMessages(bridge);
  const openResults = messages.filter((message) => message.type === 'ws-open-result');
  assert.equal(openResults.length, 2);
  assert.equal(
    openResults.every((message) => message.success === true),
    true,
  );
  assert.equal(
    messages.some((message) => message.type === 'ws-close'),
    false,
  );
  assert.deepEqual(replacementUpstream.sent, ['still current']);
  assert.deepEqual(firstUpstream.sent, []);
  await harness.stop();
});

test('a deferred ws-open parse after bridge disconnect creates no upstream socket', async () => {
  const harness = controlledWorkerHarness();
  const bridge = await harness.socket(0);
  bridge.open();
  await nextTurn();
  const conversionStarted = createDeferred<void>();
  const conversion = createDeferred<ArrayBuffer>();
  const blob = new Blob(['{"type":"ws-open","streamId":"late","path":"/"}']);
  Object.defineProperty(blob, 'arrayBuffer', {
    value: () => {
      conversionStarted.resolve();
      return conversion.promise;
    },
  });
  bridge.emitMessage(blob);
  await conversionStarted.promise;

  await harness.stop(ControlledWebSocket.OPEN);
  conversion.resolve(
    new TextEncoder().encode('{"type":"ws-open","streamId":"late","path":"/"}').buffer,
  );
  await nextTurn();

  assert.equal(ControlledWebSocket.created.length, 1);
  assert.deepEqual(bridge.sent, []);
});

test('shutdown clears the scheduled reconnect backoff timer', async () => {
  const tempRoot = mkdtempForTestSync('agent-device-companion-reconnect-stop-');
  const statePath = path.join(tempRoot, 'lease.json');
  fs.writeFileSync(statePath, '{}', 'utf8');
  const registrationFinished = createDeferred<void>();
  const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
  const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal(
    'fetch',
    async () =>
      ({
        ok: false,
        status: 503,
        headers: new Headers(),
        text: async () => {
          registrationFinished.resolve();
          return JSON.stringify({ ok: false, error: { code: 'TEMPORARY' } });
        },
      }) as Response,
  );
  const done = runCompanionTunnelWorker(
    {
      serverBaseUrl: 'http://companion.test',
      bearerToken: 'test-token',
      localBaseUrl: 'http://localhost:8081',
      registerPath: '/register',
      bridgeScope: { tenantId: 'tenant', runId: 'run', leaseId: 'lease' },
      statePath,
    },
    { leaseCheckIntervalMs: 5, reconnectDelayMs: 1_000 },
  );
  cleanupTasks.push(async () => {
    fs.rmSync(statePath, { force: true });
    await waitFor(done, 1_500, 'worker cleanup after reconnect test');
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });
  await registrationFinished.promise;
  await nextTurn();
  const backoffTimer = setTimeoutSpy.mock.results.find(
    (_, index) => setTimeoutSpy.mock.calls[index]?.[1] === 1_000,
  )?.value as ReturnType<typeof setTimeout> | undefined;
  assert.ok(backoffTimer);

  fs.rmSync(statePath, { force: true });
  await waitFor(done, 300, 'shutdown to interrupt reconnect backoff');

  assert.equal(
    clearTimeoutSpy.mock.calls.some(([timer]) => timer === backoffTimer),
    true,
  );
  fs.rmSync(tempRoot, { recursive: true, force: true });
});
