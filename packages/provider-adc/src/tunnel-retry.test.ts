import { fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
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
 * ADB as far as the first connection uses it: a private server that dials the device on `connect`
 * and holds `wait-for-device` until the device answers.
 */
const FAKE_ADB = `#!/usr/bin/env node
const net = require('node:net');
const fs = require('node:fs');
const args = process.argv.slice(2);
const socketPath = (spec) => spec.slice('localfilesystem:'.length);
if (args.includes('nodaemon')) {
  const online = Promise.withResolvers();
  net.createServer((client) => client.once('data', async (line) => {
    const command = JSON.parse(line);
    if (command[0] === 'connect') {
      const device = net.createConnection(socketPath(command[1]), () => device.write('CNXN'));
      device.once('data', () => {
        const fault = __dirname + '/fault';
        if (!fs.existsSync(fault)) return online.resolve();
        const kind = fs.readFileSync(fault, 'utf8');
        fs.unlinkSync(fault);
        if (kind === 'exit') process.kill(process.pid, 'SIGKILL');
        device.destroy();
      });
      device.on('error', () => {});
      return client.end('connected to ' + command[1]);
    }
    await online.promise;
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

type Answer = 'accept' | 'refuse' | 'close';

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
      done(next !== 'refuse', 403);
    },
  });
  endpoint.on('connection', (ws, request) => {
    open += 1;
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

unix('does not replace a connection that was ready once', async () => {
  const adc = await phone(() => 'accept');
  try {
    await adc.tunnel.connect();
    const { closed } = adc.tunnel;
    const ended = once(closed, 'abort');
    for (const ws of adc.endpoint.clients) ws.terminate();
    await ended;
    await adc.tunnel.close();
    expect(adc.tunnel.closed).toBe(closed);
    expect(adc.answers).toEqual(['accept']);
  } finally {
    await adc.stop();
  }
});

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
