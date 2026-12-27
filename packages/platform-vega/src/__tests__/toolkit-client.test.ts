import assert from 'node:assert/strict';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, test } from 'vitest';
import type { PlatformHost } from 'agent-device/plugins';
import { createVegaHostStub } from '../command-host.fixtures.ts';

const VDA = '/sdk/bin/vda';
const SERIAL = '192.168.0.10:5555';
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

/** A stand-in for the device's Automation Toolkit behind a `vda forward`, recording each request body. */
async function toolkitServer(bodies: string[]): Promise<number> {
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      bodies.push(body);
      response.end('{"jsonrpc":"2.0","id":1,"result":true}');
    });
  });
  servers.push(server);
  await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
  return (server.address() as AddressInfo).port;
}

/** The host's loopback request over a real local socket, as the core performs it. */
const requestLoopbackHttp: PlatformHost['requestLoopbackHttp'] = async ({ port, body }) =>
  await new Promise((resolve, reject) => {
    const request = httpRequest({ host: '127.0.0.1', port, method: 'POST' }, (response) => {
      let responseBody = '';
      response.on('data', (chunk) => (responseBody += chunk));
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body: responseBody }));
    });
    request.on('error', reject);
    request.end(body);
  });

/** A host whose `vda` lists `SERIAL` and answers each `forward` with the next of `ports`. */
function hostForwardingTo(ports: number[]) {
  return createVegaHostStub({
    requestLoopbackHttp,
    respond: (executable, args) => {
      if (executable === 'vega' && args[0] === 'which') return { stdout: `${VDA}\n` };
      if (args[0] === 'devices') return { stdout: `List of devices attached\n${SERIAL}\tdevice\n` };
      if (args.includes('forward')) return { stdout: `${ports.shift()}\n` };
      return { exitCode: 1, stderr: `unexpected ${executable} ${args.join(' ')}` };
    },
  });
}

test('a toolkit request is posted over one forward per device, not run in a device shell', async () => {
  const bodies: string[] = [];
  const stub = hostForwardingTo([await toolkitServer(bodies)]);

  for (const method of ['getPageSource', 'findObject']) {
    const result = await stub.toolbox.toolkit.call(SERIAL, `{"method":"${method}"}`);
    assert.equal(result, '{"jsonrpc":"2.0","id":1,"result":true}');
  }

  assert.deepEqual(bodies, ['{"method":"getPageSource"}', '{"method":"findObject"}']);
  const vdaCalls = stub.commands.filter(({ executable }) => executable === VDA);
  assert.deepEqual(
    vdaCalls.map(({ args }) => args.join(' ')),
    ['devices', `-s ${SERIAL} forward tcp:0 tcp:8383`],
  );
});

test('a refused connection is forwarded again once', async () => {
  const bodies: string[] = [];
  const closedPort = await toolkitServer([]);
  await new Promise((closed) => servers.pop()!.close(closed));
  const stub = hostForwardingTo([closedPort, await toolkitServer(bodies)]);

  const result = await stub.toolbox.toolkit.call(SERIAL, '{"method":"click"}');

  assert.equal(result, '{"jsonrpc":"2.0","id":1,"result":true}');
  assert.deepEqual(bodies, ['{"method":"click"}']);
  assert.equal(stub.commands.filter(({ args }) => args.includes('forward')).length, 2);
});

test('a toolkit that answered an error is reported, not asked again', async () => {
  const stub = hostForwardingTo([await failingServer(), 0]);

  await assert.rejects(stub.toolbox.toolkit.call(SERIAL, '{"method":"click"}'), /HTTP error/);
  assert.equal(stub.commands.filter(({ args }) => args.includes('forward')).length, 1);
});

/** A toolkit stand-in that answers every request with a server error. */
async function failingServer(): Promise<number> {
  const server = createServer((_request, response) => {
    response.statusCode = 500;
    response.end();
  });
  servers.push(server);
  await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
  return (server.address() as AddressInfo).port;
}
