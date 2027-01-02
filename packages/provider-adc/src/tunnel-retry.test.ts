import { execFile, fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createConnection, type Socket } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { mkdtempForTest } from '@agent-device/test-kit';
import { prepareAdb } from './tunnel.ts';

vi.mock('node:child_process', async (importOriginal) => {
  const child = await importOriginal<typeof import('node:child_process')>();
  return { ...child, fork: vi.fn(child.fork) };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, rm: vi.fn(fs.rm) };
});

// The pause between attempts is not under test.
vi.mock('node:timers/promises', async (importOriginal) => {
  const timers = await importOriginal<typeof import('node:timers/promises')>();
  return { ...timers, setTimeout: vi.fn(async () => {}) };
});

const unix = it.skipIf(process.platform === 'win32');

/**
 * ADB as far as the connection uses it: a private server that dials the device on `connect`, dials
 * it again by itself when it is lost, and holds `wait-for-device` until the device answers.
 */
const FAKE_ADB = `#!/usr/bin/env node
const net = require('node:net');
const fs = require('node:fs');
const args = process.argv.slice(2);
const socketPath = (spec) => spec.slice('localfilesystem:'.length);
if (args.includes('nodaemon')) {
  let online = Promise.withResolvers();
  let upload, hangUp;
  const dial = (spec) => {
    const device = net.createConnection(socketPath(spec), () => device.write('CNXN'));
    let answered = false;
    device.once('data', () => {
      const fault = __dirname + '/fault';
      if (!fs.existsSync(fault)) {
        answered = true;
        hangUp = () => device.destroy();
        upload = () => device.write(Buffer.alloc(16 * 1024 * 1024));
        return online.resolve();
      }
      const kind = fs.readFileSync(fault, 'utf8');
      fs.unlinkSync(fault);
      if (kind === 'exit') process.kill(process.pid, 'SIGKILL');
      device.destroy();
    });
    device.on('error', () => {});
    device.on('close', () => {
      if (answered) online = Promise.withResolvers();
      if (answered || redialing) {
        redialing = true;
        setTimeout(() => dial(spec), 100);
      }
    });
  };
  let redialing = false;
  net.createServer((client) => client.once('data', async (line) => {
    const command = JSON.parse(line);
    if (command[0] === 'die') process.exit();
    if (command[0] === 'reject') {
      client.pause();
      client.write('reading');
      return setTimeout(() => client.destroy(), 50);
    }
    if (command[0] === 'connect') {
      dial(command[1]);
      return client.end('connected to ' + command[1]);
    }
    await online.promise;
    if (command.includes('reverse')) fs.appendFileSync(__dirname + '/reverses', command.slice(2).join(' ') + '\\n');
    if (command.includes('upload')) upload();
    if (command.includes('hang-up')) hangUp();
    if (!command.includes('get-state')) return client.end();
    const states = __dirname + '/states';
    const [state, ...later] = fs.existsSync(states) ? JSON.parse(fs.readFileSync(states)) : ['device'];
    if (later.length) fs.writeFileSync(states, JSON.stringify(later));
    client.end(state);
  })).listen(socketPath(args[1]));
} else {
  const client = net.createConnection(socketPath(args[1]), () => client.write(JSON.stringify(args.slice(2))));
  let state = '';
  client.on('data', (bytes) => (state += bytes));
  client.on('close', () => {
    if (state === 'offline') {
      process.stderr.write('error: device offline');
      process.exitCode = 1;
    } else process.stdout.write(state);
  });
}
`;

/** The HTTP status of each refused handshake. */
const REFUSALS = { refuse: 403, busy: 409, limited: 429, down: 503, expired: 401 };
type Answer = 'accept' | 'close' | keyof typeof REFUSALS;

/** A leased phone whose endpoint takes one connection at a time and answers 403 to any other. */
async function phone(answer: (handshake: number) => Answer, adbScript = FAKE_ADB) {
  const sdk = await mkdtempForTest('adc-retry-');
  const tools = path.join(sdk, 'platform-tools');
  await mkdir(tools);
  await writeFile(path.join(tools, 'adb'), adbScript, { mode: 0o700 });
  const answers: Answer[] = [];
  let open = 0;
  const endpoint = new WebSocketServer({
    host: '127.0.0.1',
    port: 0,
    verifyClient: (_info, done) => {
      const next = open > 0 ? 'refuse' : answer(answers.length + 1);
      answers.push(next);
      if (next === 'accept' || next === 'close') done(true);
      else done(false, REFUSALS[next]);
    },
  });
  const sockets: Socket[] = [];
  endpoint.on('connection', (ws, request) => {
    open += 1;
    sockets.push(request.socket);
    request.socket.once('close', () => (open -= 1));
    if (answers.at(-1) === 'close') ws.close();
    ws.on('message', (message) => ws.send(message));
  });
  await once(endpoint, 'listening');
  const address = endpoint.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP port');
  const caller = new AbortController();
  vi.mocked(fork).mockClear();
  const tunnel = prepareAdb(
    { url: new URL(`ws://127.0.0.1:${address.port}/v2/leases/one/adb`), token: 'secret-token' },
    { ...process.env, ANDROID_HOME: sdk },
    caller.signal,
  );
  return {
    tunnel,
    caller,
    answers,
    tools,
    endpoint,
    /** The phone's side of each accepted connection, oldest first. */
    sockets,
    async adb(...args: string[]) {
      const env = { ...process.env, ANDROID_HOME: sdk };
      await promisify(execFile)(path.join(tools, 'adb'), ['-L', tunnel.socketSpec, ...args], {
        env,
      });
    },
    /** The `adb reverse` commands that reached the phone. */
    async reverses() {
      const file = path.join(tools, 'reverses');
      return existsSync(file) ? (await readFile(file, 'utf8')).trim().split('\n') : [];
    },
    /** The private directory of each attempt. */
    directories: () => vi.mocked(fork).mock.calls.map(([, argv]) => String(argv?.[1])),
    async stop() {
      await tunnel.close();
      for (const ws of endpoint.clients) ws.terminate();
      endpoint.close();
    },
  };
}

function expectRemoved(directories: string[]) {
  for (const directory of directories) {
    expect(existsSync(directory)).toBe(false);
    expect(existsSync(directory + '-closed')).toBe(false);
  }
}

unix('connects with a new private server after each refused handshake', async () => {
  const adc = await phone((handshake) => (handshake <= 2 ? 'refuse' : 'accept'));
  try {
    await adc.tunnel.connect();
    expect(adc.answers).toEqual(['refuse', 'refuse', 'accept']);
    const directories = adc.directories();
    expect(new Set(directories).size).toBe(3);
    expectRemoved(directories.slice(0, 2));
    expect(adc.tunnel.serial).toBe(`localfilesystem:${directories[2]}/device`);
    expect(adc.tunnel.socketSpec).toBe(`localfilesystem:${directories[2]}/client`);
    expect(adc.tunnel.closed.aborted).toBe(false);
  } finally {
    await adc.stop();
  }
  expectRemoved(adc.directories());
});

unix('frees the only connection of the lease before it dials again', async () => {
  const adc = await phone((handshake) => (handshake === 1 ? 'close' : 'accept'));
  try {
    await adc.tunnel.connect();
    expect(adc.answers).toEqual(['close', 'accept']);
  } finally {
    await adc.stop();
  }
});

unix('connects again when ADB reports the device offline, and keeps the ADB error', async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now');
  const recovered = await phone(() => 'accept');
  await writeFile(path.join(recovered.tools, 'states'), JSON.stringify(['offline', 'device']));
  const offline = await phone(() => 'accept');
  await writeFile(path.join(offline.tools, 'states'), JSON.stringify(['offline']));
  try {
    await recovered.tunnel.connect();
    expect(recovered.directories()).toHaveLength(2);
    vi.mocked(delay).mockImplementationOnce(async () => {
      clock.mockReturnValue(now + 60_000);
    });
    await expect(offline.tunnel.connect()).rejects.toMatchObject({
      details: { connection: 'device not ready' },
      cause: { code: 1, stderr: 'error: device offline' },
    });
  } finally {
    clock.mockRestore();
    await recovered.stop();
    await offline.stop();
  }
});

unix('gives up on a lasting refusal with a typed reason and no secret', async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now');
  const adc = await phone((handshake) => {
    if (handshake === 2) clock.mockReturnValue(now + 60_000);
    return 'refuse';
  });
  try {
    const error = await adc.tunnel.connect().catch((error: unknown) => error);
    expect(error).toMatchObject({
      code: 'COMMAND_FAILED',
      details: { reason: 'adc-tunnel-not-ready', connection: 'HTTP 403' },
    });
    expect(JSON.stringify((error as { details: unknown }).details)).not.toMatch(
      /secret-token|127\.0\.0\.1/,
    );
    expect(adc.answers).toEqual(['refuse', 'refuse']);
  } finally {
    clock.mockRestore();
    await adc.stop();
  }
  expectRemoved(adc.directories());
});

unix.each([
  ['refuses', 'HTTP 403'],
  ['is closed', 'ECONNREFUSED'],
])('starts no attempt after the retry time when the endpoint %s', async (state, connection) => {
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now');
  const adc = await phone(() => 'refuse');
  if (state === 'is closed') adc.endpoint.close();
  vi.mocked(delay).mockImplementationOnce(async () => {
    clock.mockReturnValue(now + 60_000);
  });
  try {
    await expect(adc.tunnel.connect()).rejects.toMatchObject({ details: { connection } });
    expect(adc.directories()).toHaveLength(1);
  } finally {
    clock.mockRestore();
    await adc.stop();
  }
});

unix('keeps the connection error and the cleanup when an attempt cannot close', async () => {
  const adc = await phone(() => 'refuse');
  vi.mocked(rm).mockRejectedValueOnce(new Error('temporary cleanup failure'));
  try {
    await expect(adc.tunnel.connect()).rejects.toMatchObject({
      details: { connection: 'HTTP 403' },
    });
    expect(adc.directories()).toHaveLength(1);
  } finally {
    await adc.stop();
  }
  expectRemoved(adc.directories());
});

unix.each(['drop', 'exit'])(
  'connects again after the private server fails the first connection by %s',
  async (fault) => {
    const adc = await phone(() => 'accept');
    await writeFile(path.join(adc.tools, 'fault'), fault);
    try {
      await adc.tunnel.connect();
      expect(adc.directories()).toHaveLength(2);
    } finally {
      await adc.stop();
    }
  },
);

unix('tries again when the first connection took longer than the retry time to fail', async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now');
  const adc = await phone((handshake) => {
    if (handshake > 1) return 'accept';
    clock.mockReturnValue(now + 11_000);
    return 'refuse';
  });
  try {
    await adc.tunnel.connect();
    expect(adc.answers).toEqual(['refuse', 'accept']);
  } finally {
    clock.mockRestore();
    await adc.stop();
  }
});

unix('does not connect again after the caller cancels', async () => {
  const adc = await phone(() => {
    adc.caller.abort(new Error('canceled'));
    return 'refuse';
  });
  try {
    await expect(adc.tunnel.connect()).rejects.toMatchObject({ code: 'COMMAND_FAILED' });
    expect(adc.directories()).toHaveLength(1);
  } finally {
    await adc.stop();
  }
});

unix.each([
  ['missing', '#!/nonexistent/interpreter\n'],
  ['broken', '#!/bin/sh\nexit 1\n'],
])('does not start a %s adb again', async (_name, script) => {
  const adc = await phone(() => 'accept', script);
  try {
    await expect(adc.tunnel.connect()).rejects.toMatchObject({
      details: { reason: 'adc-tunnel-not-ready' },
    });
    expect(adc.directories()).toHaveLength(1);
    expect(adc.answers).toEqual([]);
  } finally {
    await adc.stop();
  }
});

/** Lets `count` liveness probes run, with time for the sockets to work between two probes. */
async function probe(count: number, between = async () => {}) {
  for (let index = 0; index < count; index += 1) {
    await between();
    await new Promise((resolve) => setTimeout(resolve, 60));
    vi.advanceTimersByTime(5000);
  }
}

function isOnline(tunnel: ReturnType<typeof prepareAdb>) {
  try {
    tunnel.requireOnline();
    return true;
  } catch {
    return false;
  }
}

const reconnecting = expect.objectContaining({
  details: expect.objectContaining({ reason: 'adc-tunnel-reconnecting', retriable: true }),
});

unix(
  'notices a connection that stops answering without a close frame',
  async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const adc = await phone((handshake) => (handshake === 1 ? 'accept' : 'busy'));
    try {
      await adc.tunnel.connect();
      await probe(12);
      expect(adc.answers).toEqual(['accept']);
      for (const ws of adc.endpoint.clients) ws.pause();
      await probe(4);
      expect(isOnline(adc.tunnel)).toBe(true);
      await probe(3);
      expect(() => adc.tunnel.requireOnline()).toThrow(reconnecting);
    } finally {
      vi.useRealTimers();
      await adc.stop();
    }
  },
  10_000,
);

unix(
  'keeps a connection that takes only 32 KB of a full send queue per probe',
  async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const adc = await phone((handshake) => (handshake === 1 ? 'accept' : 'busy'));
    try {
      await adc.tunnel.connect();
      const [ws] = adc.endpoint.clients;
      let allowance = 0;
      ws!.removeAllListeners('message');
      adc.sockets[0]!.on('data', (bytes: Buffer) => {
        allowance -= bytes.length;
        if (allowance <= 0) ws!.pause();
      });
      ws!.pause();
      await adc.adb('upload');
      await probe(12, async () => {
        allowance += 32 * 1024;
        // One read can take 64 KB, which uses up two probes.
        if (allowance > 0) ws!.resume();
        await vi.waitFor(() => expect(allowance).toBeLessThanOrEqual(0), 4000);
      });
      expect(adc.answers).toEqual(['accept']);
      expect(isOnline(adc.tunnel)).toBe(true);
      // The queue is still full, but nothing takes it any more.
      await probe(7);
      expect(isOnline(adc.tunnel)).toBe(false);
    } finally {
      vi.useRealTimers();
      await adc.stop();
    }
  },
  10_000,
);

unix.each(['refuse', 'busy', 'limited', 'down'] as const)(
  'connects again to the same phone after a silent drop when the endpoint first answers %s',
  async (refusal) => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const adc = await phone((handshake) => ([2, 3].includes(handshake) ? refusal : 'accept'));
    try {
      await adc.tunnel.connect();
      const { serial, socketSpec } = adc.tunnel;
      adc.tunnel.reverses.set('tcp:1', ['reverse', '--no-rebind', 'tcp:1', 'tcp:2']);
      for (const ws of adc.endpoint.clients) ws.pause();
      await probe(7);
      vi.useRealTimers();
      expect(() => adc.tunnel.requireOnline()).toThrow(reconnecting);
      adc.sockets[0]!.destroy();
      await vi.waitFor(() => adc.tunnel.requireOnline(), 5000);
      expect(adc.answers.at(-1)).toBe('accept');
      expect(adc.answers.filter((answer) => answer === refusal).length).toBeGreaterThan(1);
      expect(adc.tunnel).toMatchObject({ serial, socketSpec });
      expect(adc.tunnel.closed.aborted).toBe(false);
      expect(adc.directories()).toHaveLength(1);
      expect(await adc.reverses()).toEqual(['reverse --no-rebind tcp:1 tcp:2']);
    } finally {
      vi.useRealTimers();
      await adc.stop();
    }
    expectRemoved(adc.directories());
  },
  10_000,
);

unix(
  'is ready only on the newest connection when a second drop follows the first',
  async () => {
    const adc = await phone(() => 'accept');
    const online: boolean[] = [];
    adc.endpoint.on('connection', () => {
      online.push(isOnline(adc.tunnel));
      // The first redial drops as soon as the device answered on it.
      if (adc.sockets.length === 2) setTimeout(() => adc.sockets[1]!.destroy(), 20);
    });
    try {
      await adc.tunnel.connect();
      adc.sockets[0]!.destroy();
      await vi.waitFor(() => expect(adc.sockets).toHaveLength(3), 5000);
      await vi.waitFor(() => adc.tunnel.requireOnline(), 5000);
      expect(online).toEqual([true, false, false]);
      expect(adc.sockets.map((socket) => socket.destroyed)).toEqual([true, true, false]);
    } finally {
      await adc.stop();
    }
  },
  10_000,
);

unix(
  'connects again when the device server gives up a ready connection',
  async () => {
    const adc = await phone(() => 'accept');
    try {
      await adc.tunnel.connect();
      const { link } = adc.tunnel;
      await adc.adb('hang-up');
      await vi.waitFor(() => expect(adc.answers).toHaveLength(2), 5000);
      await vi.waitFor(() => adc.tunnel.requireOnline(), 5000);
      expect(adc.tunnel.link).not.toBe(link);
    } finally {
      await adc.stop();
    }
  },
  10_000,
);

unix(
  'removes a reverse that is released while it is restored',
  async () => {
    const adc = await phone(() => 'accept');
    try {
      await adc.tunnel.connect();
      const { reverses } = adc.tunnel;
      reverses.set('tcp:1', ['reverse', 'tcp:1', 'tcp:1']);
      reverses.set('tcp:2', ['reverse', 'tcp:2', 'tcp:2']);
      adc.sockets[0]!.destroy();
      await vi.waitFor(async () => expect(await adc.reverses()).toHaveLength(1), {
        timeout: 5000,
        interval: 5,
      });
      reverses.delete('tcp:1');
      await vi.waitFor(() => adc.tunnel.requireOnline(), 5000);
      expect(await adc.reverses()).toEqual([
        'reverse tcp:1 tcp:1',
        'reverse tcp:2 tcp:2',
        'reverse --remove tcp:1',
      ]);
    } finally {
      await adc.stop();
    }
  },
  10_000,
);

/** Ends the whole connection and checks that the device server reaches no phone afterwards. */
async function expectNoLaterDial(adc: Awaited<ReturnType<typeof phone>>) {
  expect(() => adc.tunnel.requireOnline()).toThrow('ADC device connection ended.');
  const dials = adc.answers.length;
  await new Promise((resolve) => setTimeout(resolve, 400));
  expect(adc.answers).toHaveLength(dials);
  await vi.waitFor(() => expect(adc.endpoint.clients.size).toBe(0));
}

unix(
  'keeps the connection when the ADB server cuts one client, and ends with the server',
  async () => {
    const adc = await phone(() => 'accept');
    const control = adc.tunnel.socketSpec;
    try {
      await adc.tunnel.connect();
      const client = createConnection(control.slice('localfilesystem:'.length));
      client.on('error', () => {});
      client.write(JSON.stringify(['reject']));
      await once(client, 'data');
      const cut = new Promise((resolve) => client.once('close', resolve));
      client.write(Buffer.alloc(4 * 1024 * 1024));
      await cut;
      await adc.adb('get-state');
      expect(adc.tunnel.closed.aborted).toBe(false);
      expect(adc.answers).toEqual(['accept']);
      const ended = once(adc.tunnel.closed, 'abort');
      await adc.adb('die');
      await ended;
    } finally {
      await adc.stop();
    }
  },
);

unix('ends at once and dials no more when the lease token is rejected', async () => {
  const adc = await phone((handshake) => (handshake === 1 ? 'accept' : 'expired'));
  try {
    await adc.tunnel.connect();
    const ended = once(adc.tunnel.closed, 'abort');
    adc.sockets[0]!.destroy();
    await ended;
    expect(adc.answers).toEqual(['accept', 'expired']);
    await expectNoLaterDial(adc);
  } finally {
    await adc.stop();
  }
});

unix(
  'ends and dials no more after the whole reconnect time',
  async () => {
    const adc = await phone((handshake) => (handshake === 1 ? 'accept' : 'busy'));
    const budget = new AbortController();
    try {
      await adc.tunnel.connect();
      const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(budget.signal);
      const ended = once(adc.tunnel.closed, 'abort');
      adc.sockets[0]!.destroy();
      await vi.waitFor(() => expect(adc.answers.length).toBeGreaterThan(2), 5000);
      expect(timeout).toHaveBeenCalledExactlyOnceWith(30_000);
      expect(adc.tunnel.closed.aborted).toBe(false);
      budget.abort();
      await ended;
      await expectNoLaterDial(adc);
    } finally {
      vi.restoreAllMocks();
      await adc.stop();
    }
  },
  10_000,
);

unix.each(['busy', 'accept'] as const)(
  'stops a reconnect at once when the session closes, endpoint answer %s',
  async (answer) => {
    const adc = await phone((handshake) => (handshake === 1 ? 'accept' : answer));
    try {
      await adc.tunnel.connect();
      adc.sockets[0]!.destroy();
      await vi.waitFor(() => expect(adc.answers.length).toBeGreaterThan(1), 5000);
      const closing = adc.tunnel.close();
      await expectNoLaterDial(adc);
      await closing;
    } finally {
      await adc.stop();
    }
    expectRemoved(adc.directories());
  },
  10_000,
);

unix('reports the private server ready only when its socket accepts', async () => {
  const root = await mkdtempForTest('adc-listening-');
  const directory = path.join(root, 'sockets');
  await mkdir(directory);
  const script = path.join(root, 'server.cjs');
  const marker = path.join(root, 'listening');
  // A socket file whose listener is gone refuses, as one does between bind() and listen().
  await writeFile(
    script,
    `const net = require('node:net');
const fs = require('node:fs');
const [socket, marker] = process.argv.slice(2);
const bound = net.createServer().listen(socket + '-early', () => {
  fs.linkSync(socket + '-early', socket + '-bound');
  bound.close(() => {
    fs.renameSync(socket + '-bound', socket);
    setTimeout(() => {
      fs.unlinkSync(socket);
      fs.writeFileSync(marker, '');
      net.createServer().listen(socket);
    }, 500);
  });
});`,
  );
  const helper = new URL('./device-server.mjs', import.meta.url);
  const socket = path.join(directory, 'server');
  const supervisor = fork(helper, [process.execPath, directory, '', script, socket, marker], {
    execArgv: [],
  });
  const exited = once(supervisor, 'exit');
  try {
    await once(supervisor, 'message');
    expect(existsSync(marker)).toBe(true);
  } finally {
    supervisor.disconnect();
    await exited;
  }
});
