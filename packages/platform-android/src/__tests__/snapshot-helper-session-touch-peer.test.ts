import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import net from 'node:net';
import { test, vi } from 'vitest';
import {
  AppError,
  createRequestCanceledError,
  isRequestCanceledError,
  normalizeError,
} from '@agent-device/kernel/errors';
import {
  getLiveAndroidSnapshotHelperSession,
  retireFailedAndroidSnapshotHelperSession,
  stopAndroidSnapshotHelperSession,
} from '../snapshot-helper-session-lifecycle.ts';
import {
  isAndroidSnapshotHelperSessionPeerUnverified,
  sendAndroidSnapshotHelperSessionCommand,
} from '../snapshot-helper-session-protocol.ts';
import { runAndroidSnapshotHelperSessionTouchCommand } from '../snapshot-helper-session.ts';
import { FIXTURE_SESSION_SECRET, onSessionCommand } from './snapshot-helper-session.fixtures.ts';

vi.mock('../snapshot-helper-session-lifecycle.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../snapshot-helper-session-lifecycle.ts')>()),
  isCurrentAndroidSnapshotHelperSession: vi.fn(() => true),
  getLiveAndroidSnapshotHelperSession: vi.fn(),
  retireFailedAndroidSnapshotHelperSession: vi.fn(),
  stopAndroidSnapshotHelperSession: vi.fn(async () => true),
}));

/** The session the mocked lookup answers, held by the command as a caller would. */
const heldSession = async () =>
  (await getLiveAndroidSnapshotHelperSession('android:emulator-touch-peer'))!;

const HELPER = { packageName: 'snapshot-helper', runner: 'runner' };

test('an input sent to a listener that cannot prove the secret falls back before any command byte', async () => {
  // Another process bound the session's socket name after the helper exited: it answers, but not
  // with a proof of the secret the session holds.
  const received: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('data', (chunk) => received.push(chunk.toString('utf8')));
    socket.once('data', () => socket.end(`${'00'.repeat(32)} ${'11'.repeat(32)}\n`));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  vi.mocked(getLiveAndroidSnapshotHelperSession).mockResolvedValue({
    helper: HELPER,
    port: address.port,
    secret: Buffer.alloc(32, 5),
  } as NonNullable<Awaited<ReturnType<typeof getLiveAndroidSnapshotHelperSession>>>);
  const typed = Buffer.from(JSON.stringify({ kind: 'fill', text: 'typed secret' })).toString(
    'base64',
  );
  try {
    const headers = await runAndroidSnapshotHelperSessionTouchCommand({
      deviceKey: 'android:emulator-touch-peer',
      session: await heldSession(),
      action: 'input',
      helper: HELPER,
      payloadBase64: typed,
      timeoutMs: 2_000,
    });
    // `undefined` sends this call down the one-shot path; the session is retired with a backoff.
    assert.equal(headers, undefined);
    assert.equal(vi.mocked(retireFailedAndroidSnapshotHelperSession).mock.calls.length, 1);
    assert.match(received.join(''), /^[0-9a-f]{64}\n$/);
    assert.equal(received.join('').includes(typed), false);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});

async function listenOnce(onSocket: (socket: net.Socket) => void) {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    onSocket(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const close = async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  };
  return { port: address.port, close };
}

test('authenticated helper response stops at its byte ceiling', async () => {
  const listener = await listenOnce((socket) => {
    onSessionCommand(socket, () => {
      socket.write(Buffer.alloc(32 * 1024 * 1024 + 1));
    });
  });
  try {
    const outcome = await sendAndroidSnapshotHelperSessionCommand(
      { port: listener.port, secret: Buffer.from(FIXTURE_SESSION_SECRET, 'hex') },
      'snapshot req-oversized',
      5_000,
    );
    // The command was sent, so an oversized answer leaves its effect unknown.
    assert.equal(outcome.kind, 'sentUnknown');
    const error = outcome.kind === 'sentUnknown' ? outcome.error : undefined;
    assert.ok(
      error instanceof AppError &&
        error.details?.reason === 'android_snapshot_helper_session_response_too_large',
    );
  } finally {
    await listener.close();
  }
});

test.each([
  { label: 'a refused connection', closedBeforeConnect: true },
  { label: 'a socket that closes before the hello', closedBeforeConnect: false },
])(
  '$label sends nothing, so the caller falls back without a backoff',
  async ({ closedBeforeConnect }) => {
    vi.clearAllMocks();
    const received: string[] = [];
    const listener = await listenOnce((socket) => {
      socket.on('data', (chunk) => received.push(chunk.toString('utf8')));
      socket.destroy();
    });
    if (closedBeforeConnect) await listener.close();
    vi.mocked(getLiveAndroidSnapshotHelperSession).mockResolvedValue({
      helper: HELPER,
      port: listener.port,
      secret: Buffer.alloc(32, 5),
    } as NonNullable<Awaited<ReturnType<typeof getLiveAndroidSnapshotHelperSession>>>);
    try {
      const outcome = await runAndroidSnapshotHelperSessionTouchCommand({
        deviceKey: 'android:emulator-touch-transport',
        session: await heldSession(),
        action: 'input',
        helper: HELPER,
        timeoutMs: 2_000,
      });
      // No command byte left the host, so even a mutation falls back: the session is stopped and the
      // caller runs the action another way. A gone helper earns no unverified-peer backoff.
      assert.equal(outcome, undefined);
      assert.equal(vi.mocked(retireFailedAndroidSnapshotHelperSession).mock.calls.length, 0);
      assert.equal(vi.mocked(stopAndroidSnapshotHelperSession).mock.calls.length, 1);
      const cause = vi.mocked(stopAndroidSnapshotHelperSession).mock.calls[0]?.[1]?.cause;
      assert.ok(cause instanceof AppError && cause.details?.dispatched === 'no');
      assert.equal(cause.details?.reason, 'android_snapshot_helper_session_not_sent');
      // Nothing past the client nonce can have reached the listener.
      assert.match(received.join(''), /^([0-9a-f]{64}\n)?$/);
      if (closedBeforeConnect)
        assert.match(JSON.stringify(normalizeError(cause.cause)), /ECONNREFUSED/);
    } finally {
      if (!closedBeforeConnect) await listener.close();
    }
  },
);

const SECRET = Buffer.alloc(32, 5);

function serverProof(clientNonce: string, serverNonce: string): string {
  return createHmac('sha256', SECRET)
    .update(`agent-device-session-server|${clientNonce}${serverNonce}`)
    .digest('hex');
}

function liveSessionOn(port: number, secret = SECRET): void {
  vi.mocked(getLiveAndroidSnapshotHelperSession).mockResolvedValue({
    helper: HELPER,
    port,
    secret,
  } as NonNullable<Awaited<ReturnType<typeof getLiveAndroidSnapshotHelperSession>>>);
}

test.each([
  { label: 'a hello longer than one nonce and one proof', extra: ` ${'a'.repeat(200)}` },
  { label: 'a hello with a third field', extra: ' x' },
])('$label is refused even with a valid proof', async ({ extra }) => {
  vi.clearAllMocks();
  const received: string[] = [];
  const serverNonce = 'ef'.repeat(32);
  const listener = await listenOnce((socket) => {
    socket.on('data', (chunk) => received.push(chunk.toString('utf8')));
    socket.once('data', (chunk) => {
      const clientNonce = chunk.toString('utf8').trim();
      socket.write(`${serverNonce} ${serverProof(clientNonce, serverNonce)}${extra}\n`);
    });
  });
  liveSessionOn(listener.port);
  try {
    const headers = await runAndroidSnapshotHelperSessionTouchCommand({
      deviceKey: 'android:emulator-touch-hello',
      session: await heldSession(),
      action: 'input',
      helper: HELPER,
      payloadBase64: Buffer.from('{"kind":"key","keyCode":4}').toString('base64'),
      timeoutMs: 2_000,
    });
    assert.equal(headers, undefined);
    assert.match(received.join(''), /^[0-9a-f]{64}\n$/);
  } finally {
    await listener.close();
  }
});

test.each([
  { label: 'before the hello falls back', proveHello: false },
  { label: 'after a proven hello discloses dispatched=unknown', proveHello: true },
])('an input timeout $label', async ({ proveHello }) => {
  vi.clearAllMocks();
  const listener = await listenOnce((socket) => {
    // The fixture helper proves the secret and then never answers the command.
    if (proveHello) onSessionCommand(socket, () => {});
  });
  liveSessionOn(listener.port, Buffer.from(FIXTURE_SESSION_SECRET, 'hex'));
  try {
    const outcome = await runAndroidSnapshotHelperSessionTouchCommand({
      deviceKey: 'android:emulator-touch-timeout',
      session: await heldSession(),
      action: 'input',
      helper: HELPER,
      payloadBase64: Buffer.from('{"kind":"key","keyCode":4}').toString('base64'),
      timeoutMs: 100,
    }).catch((error: unknown) => error);
    if (proveHello) {
      assert.ok(outcome instanceof AppError);
      assert.equal(outcome.details?.dispatched, 'unknown');
    } else {
      // The command never left the host, so the caller runs the input another way.
      assert.equal(outcome, undefined);
      const cause = vi.mocked(stopAndroidSnapshotHelperSession).mock.calls[0]?.[1]?.cause;
      assert.ok(cause instanceof AppError && cause.details?.dispatched === 'no');
    }
  } finally {
    await listener.close();
  }
});

test.each([
  {
    label: 'a valid hello followed by more bytes in the same chunk',
    answer: (clientNonce: string) =>
      `${'ef'.repeat(32)} ${serverProof(clientNonce, 'ef'.repeat(32))}\nagentDeviceProtocol=x\n\n`,
  },
  { label: '4 KiB with no newline', answer: () => 'a'.repeat(4096) },
])('$label is refused after at most one hello line', async ({ answer }) => {
  const received: string[] = [];
  const listener = await listenOnce((socket) => {
    socket.on('data', (chunk) => received.push(chunk.toString('utf8')));
    socket.once('data', (chunk) => socket.write(answer(chunk.toString('utf8').trim())));
  });
  try {
    const outcome = await sendAndroidSnapshotHelperSessionCommand(
      { port: listener.port, secret: SECRET },
      'input req-1 e30=',
      2_000,
    );
    assert.equal(outcome.kind, 'notSent');
    const refusal = outcome.kind === 'notSent' ? outcome.error : undefined;
    assert.ok(isAndroidSnapshotHelperSessionPeerUnverified(refusal));
    const receivedBytes = (refusal as AppError).details?.receivedBytes;
    assert.ok(typeof receivedBytes === 'number' && receivedBytes <= 130, `kept ${receivedBytes}`);
    // The client proof and the command never left the host.
    assert.match(received.join(''), /^[0-9a-f]{64}\n$/);
  } finally {
    await listener.close();
  }
});

test('a proven helper that closes without an answer leaves the command effect unknown', async () => {
  const listener = await listenOnce((socket) => {
    onSessionCommand(socket, () => socket.end());
  });
  try {
    const outcome = await sendAndroidSnapshotHelperSessionCommand(
      { port: listener.port, secret: Buffer.from(FIXTURE_SESSION_SECRET, 'hex') },
      'input req-closed e30=',
      2_000,
    );
    // The command was written, so a close before any answer byte is not an empty answer.
    assert.equal(outcome.kind, 'sentUnknown');
    const error = outcome.kind === 'sentUnknown' ? outcome.error : undefined;
    assert.ok(error instanceof AppError);
    assert.equal(error.details?.reason, 'android_snapshot_helper_session_exchange_failed');
    assert.equal(error.details?.dispatched, 'unknown');
    assert.equal(
      error.details?.hint,
      'The command may have run. Take a new snapshot, then continue from what the screen shows. Do not repeat the command before you look.',
    );
  } finally {
    await listener.close();
  }
});

test('an input cancelled after it was written is disclosed as possibly dispatched', async () => {
  vi.clearAllMocks();
  const controller = new AbortController();
  const cancellation = createRequestCanceledError();
  const commands: string[] = [];
  const listener = await listenOnce((socket) => {
    // The helper takes the command; the caller cancels before any answer arrives.
    onSessionCommand(socket, (command) => {
      commands.push(command);
      controller.abort(cancellation);
    });
  });
  liveSessionOn(listener.port, Buffer.from(FIXTURE_SESSION_SECRET, 'hex'));
  try {
    const outcome = await runAndroidSnapshotHelperSessionTouchCommand({
      deviceKey: 'android:emulator-touch-cancelled',
      session: await heldSession(),
      action: 'input',
      helper: HELPER,
      payloadBase64: Buffer.from('{"kind":"key","keyCode":4}').toString('base64'),
      timeoutMs: 2_000,
      signal: controller.signal,
    }).catch((error: unknown) => error);

    assert.equal(commands.length, 1);
    // Still the request's cancellation, now saying the input may have run.
    assert.ok(isRequestCanceledError(outcome));
    assert.equal((outcome as AppError).details?.dispatched, 'unknown');
    // The shared cancellation that every other waiter sees is left as it was.
    assert.equal(cancellation.details?.dispatched, undefined);
  } finally {
    await listener.close();
  }
});

test('a command whose session was replaced during the hello is never written', async () => {
  const commands: string[] = [];
  const listener = await listenOnce((socket) => {
    onSessionCommand(socket, (command) => commands.push(command));
  });
  try {
    const outcome = await sendAndroidSnapshotHelperSessionCommand(
      { port: listener.port, secret: Buffer.from(FIXTURE_SESSION_SECRET, 'hex') },
      'input req-replaced e30=',
      2_000,
      undefined,
      // The proof arrived, but the session is no longer the device's current one.
      () => false,
    );
    assert.equal(outcome.kind, 'notSent');
    const error = outcome.kind === 'notSent' ? outcome.error : undefined;
    assert.ok(error instanceof AppError);
    assert.equal(error.details?.reason, 'android_snapshot_helper_session_generation_changed');
    assert.equal(error.details?.dispatched, 'no');
    assert.deepEqual(commands, []);
  } finally {
    await listener.close();
  }
});
