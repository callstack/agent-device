import assert from 'node:assert/strict';
import net, { type Server } from 'node:net';
import { afterEach, test, vi } from 'vitest';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { createUsbmuxRunnerTransport } from '../runner-usbmux.ts';
import { readUsbmuxDeviceUdids } from '../runner-usbmux-protocol.ts';
import { IOS_DEVICE } from './device-fixtures.ts';
import {
  buildPacket,
  cleanupUsbmuxFixtures,
  createFakeUsbmuxd,
  createSocketPath,
  hostToNetworkPort,
  type FakeDevice,
  readHttpRequest,
  readPacket,
} from './runner-usbmux-fixtures.ts';

const DEVICE_UDID = '00008020-001C2D2234567890';
/** A CoreDevice-paired phone: it has a CoreDevice tunnel to fall back to. */
const coreDevicePhone: DeviceInfo = {
  ...IOS_DEVICE,
  id: DEVICE_UDID,
  iosPhysicalDeviceBackend: 'coredevice',
};
/** An XCTest-backed phone: usbmux is its only route, so a Wi-Fi sync entry is used. */
const xctestPhone: DeviceInfo = {
  ...IOS_DEVICE,
  id: DEVICE_UDID,
  iosPhysicalDeviceBackend: 'xctest',
};
const USBMUX_DEVICE_ID = 42;
const RUNNER_PORT = 51_234;
const RUNNER_ENDPOINT = { port: RUNNER_PORT, token: 'runner-token-fixture' };
const openServers: Server[] = [];
const socketDirectories: string[] = [];

afterEach(async () => {
  await cleanupUsbmuxFixtures(openServers, socketDirectories);
});

test('xctest runner commands use usbmux device lookup and port transport', async () => {
  const socketPath = await createSocketPath(socketDirectories);
  const { done: serverDone } = await createFakeUsbmuxd(
    openServers,
    socketPath,
    async (socket, connectionIndex) => {
      if (connectionIndex === 0) {
        const request = await readPacket(socket);
        assert.match(request, /<string>ListDevices<\/string>/);
        socket.end(
          buildPacket(
            `<plist><dict><key>DeviceList</key><array><dict>
            <key>DeviceID</key><integer>${USBMUX_DEVICE_ID}</integer>
            <key>Properties</key><dict>
              <key>SerialNumber</key><string>${DEVICE_UDID}</string>
            </dict>
          </dict></array></dict></plist>`,
          ),
        );
        return;
      }

      const connectRequest = await readPacket(socket);
      assert.match(connectRequest, /<string>Connect<\/string>/);
      assert.match(
        connectRequest,
        new RegExp(`<key>DeviceID</key><integer>${USBMUX_DEVICE_ID}</integer>`),
      );
      assert.match(
        connectRequest,
        new RegExp(`<key>PortNumber</key><integer>${hostToNetworkPort(RUNNER_PORT)}</integer>`),
      );
      socket.write(
        buildPacket(
          '<plist><dict><key>MessageType</key><string>Result</string><key>Number</key><integer>0</integer></dict></plist>',
        ),
      );

      const request = await readHttpRequest(socket);
      assert.match(request.head, /^X-Agent-Device-Runner-Token: runner-token-fixture$/m);
      assert.deepEqual(JSON.parse(request.body), {
        command: 'uptime',
        commandId: 'runner-usbmux-test',
      });
      const body = JSON.stringify({ ok: true, data: { uptimeMs: 123 } });
      socket.end(
        [
          'HTTP/1.1 200 OK',
          'Content-Type: application/json',
          `Content-Length: ${Buffer.byteLength(body)}`,
          'X-Agent-Device-Runner-Auth: required',
          'Connection: close',
          '',
          body,
        ].join('\r\n'),
      );
    },
  );

  const response = await createUsbmuxRunnerTransport(socketPath).postCommand(
    xctestPhone,
    RUNNER_ENDPOINT,
    { command: 'uptime', commandId: 'runner-usbmux-test' },
    2_000,
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('X-Agent-Device-Runner-Auth'), 'required');
  assert.deepEqual(await response.json(), { ok: true, data: { uptimeMs: 123 } });
  await serverDone;
});

/**
 * Serves ListDevices from `devices`, then answers Connect with `connectResult`.
 * Records the DeviceID the client asked to connect to, which is what proves
 * selection picked the right device rather than the right position.
 */
async function serveUsbmuxDevices(
  socketPath: string,
  devices: FakeDevice[],
  connectResult = 0,
): Promise<{ connectedDeviceId: () => number | undefined }> {
  let connectedDeviceId: number | undefined;
  await createFakeUsbmuxd(openServers, socketPath, async (socket, connectionIndex) => {
    if (connectionIndex === 0) {
      await readPacket(socket);
      const entries = devices
        .map(
          (device) =>
            `<dict><key>DeviceID</key><integer>${device.deviceId}</integer>` +
            `<key>Properties</key><dict>` +
            `<key>SerialNumber</key><string>${device.udid}</string>` +
            `<key>ConnectionType</key><string>${device.connectionType ?? 'USB'}</string>` +
            `</dict></dict>`,
        )
        .join('');
      socket.end(
        buildPacket(`<plist><dict><key>DeviceList</key><array>${entries}</array></dict></plist>`),
      );
      return;
    }
    const connectRequest = await readPacket(socket);
    const match = /<key>DeviceID<\/key><integer>(\d+)<\/integer>/.exec(
      connectRequest.replaceAll(/\s+/g, ''),
    );
    connectedDeviceId = match ? Number(match[1]) : undefined;
    socket.end(
      buildPacket(
        `<plist><dict><key>MessageType</key><string>Result</string><key>Number</key><integer>${connectResult}</integer></dict></plist>`,
      ),
    );
  });
  return { connectedDeviceId: () => connectedDeviceId };
}

async function postThroughFakeUsbmux(
  socketPath: string,
  device: DeviceInfo = xctestPhone,
): Promise<unknown> {
  return await createUsbmuxRunnerTransport(socketPath)
    .postCommand(device, RUNNER_ENDPOINT, { command: 'uptime' }, 5_000)
    .catch((error: unknown) => error);
}

test('selects the requested device by UDID regardless of its position in the list', async () => {
  const target = { deviceId: 77, udid: DEVICE_UDID };
  const others = [
    { deviceId: 11, udid: '00008030-000000000000AAAA' },
    { deviceId: 22, udid: '00008040-000000000000BBBB' },
  ];

  for (const devices of [
    [target, ...others],
    [...others, target],
    [others[0]!, target, others[1]!],
  ]) {
    const socketPath = await createSocketPath(socketDirectories);
    const server = await serveUsbmuxDevices(socketPath, devices);
    await postThroughFakeUsbmux(socketPath);
    assert.equal(server.connectedDeviceId(), 77);
  }
});

test('never matches a different device whose UDID merely shares a prefix', async () => {
  const socketPath = await createSocketPath(socketDirectories);
  const server = await serveUsbmuxDevices(socketPath, [
    { deviceId: 5, udid: `${DEVICE_UDID}0` },
    { deviceId: 6, udid: DEVICE_UDID.slice(0, -1) },
  ]);

  const error = await postThroughFakeUsbmux(socketPath);

  assert.equal((error as AppError).code, 'DEVICE_NOT_FOUND');
  assert.equal(server.connectedDeviceId(), undefined);
});

/**
 * A Wi-Fi sync ("Network") entry reaches the phone over `fe80::%en0`, where the runner's listener
 * refuses the connection, so it is usable only as a last resort: for a cabled phone the USB entry
 * wins (#1403), and for a CoreDevice phone the CoreDevice tunnel wins instead (#4107). A phone with
 * no CoreDevice backend has no tunnel, so its Network entry stays the route.
 */
test.each([
  {
    name: 'prefers USB when Network is listed first',
    device: coreDevicePhone,
    devices: [
      { deviceId: 552, udid: DEVICE_UDID, connectionType: 'Network' },
      { deviceId: 551, udid: DEVICE_UDID, connectionType: 'USB' },
    ],
    expectedDeviceId: 551,
  },
  {
    name: 'prefers USB when USB is listed first',
    device: coreDevicePhone,
    devices: [
      { deviceId: 551, udid: DEVICE_UDID, connectionType: 'USB' },
      { deviceId: 552, udid: DEVICE_UDID, connectionType: 'Network' },
    ],
    expectedDeviceId: 551,
  },
  {
    name: 'uses the first Network match when USB is absent and no tunnel exists',
    device: xctestPhone,
    devices: [
      { deviceId: 552, udid: DEVICE_UDID, connectionType: 'Network' },
      { deviceId: 553, udid: DEVICE_UDID, connectionType: 'Network' },
    ],
    expectedDeviceId: 552,
  },
  {
    name: 'ignores USB entries for a different UDID',
    device: xctestPhone,
    devices: [
      { deviceId: 552, udid: DEVICE_UDID, connectionType: 'Network' },
      { deviceId: 551, udid: `${DEVICE_UDID}0`, connectionType: 'USB' },
    ],
    expectedDeviceId: 552,
  },
  {
    name: 'ignores USB entries with an invalid device ID',
    device: xctestPhone,
    devices: [
      { deviceId: 552, udid: DEVICE_UDID, connectionType: 'Network' },
      { deviceId: 0, udid: DEVICE_UDID, connectionType: 'USB' },
    ],
    expectedDeviceId: 552,
  },
])('$name', async ({ device, devices, expectedDeviceId }) => {
  const socketPath = await createSocketPath(socketDirectories);
  const server = await serveUsbmuxDevices(socketPath, devices, 3);

  const error = await postThroughFakeUsbmux(socketPath, device);

  assert.equal((error as AppError).code, 'COMMAND_FAILED');
  assert.equal(server.connectedDeviceId(), expectedDeviceId);
});

// One Network entry and no cable: Finder's "Show this iPhone when on Wi-Fi" is what puts that entry
// in the list at all, and it is the state the reporter's taps failed in (#4107). The fake daemon
// would refuse the runner port (result 3), so a dialed entry reports "the runner is not listening"
// and a refused one reports the route refusal — the two outcomes cannot be confused.
async function serveWifiSyncOnlyDevice(): Promise<{
  socketPath: string;
  connectedDeviceId: () => number | undefined;
}> {
  const socketPath = await createSocketPath(socketDirectories);
  const server = await serveUsbmuxDevices(
    socketPath,
    [{ deviceId: 552, udid: DEVICE_UDID, connectionType: 'Network' }],
    3,
  );
  return { socketPath, connectedDeviceId: server.connectedDeviceId };
}

test('a CoreDevice phone with only a Wi-Fi sync entry is reported unattached so its tunnel route runs', async () => {
  const { socketPath, connectedDeviceId } = await serveWifiSyncOnlyDevice();

  const appError = (await postThroughFakeUsbmux(socketPath, coreDevicePhone)) as AppError;

  // The verdict is the one the route already falls back on: usbmux is not this command's route, so
  // the command goes to the CoreDevice tunnel instead of failing on a Wi-Fi sync connection the
  // runner's listener refuses.
  assert.equal(appError.code, 'DEVICE_NOT_FOUND');
  assert.equal(appError.details?.usbmuxDeviceAttached, false);
  assert.equal(appError.details?.usbmuxNetworkEntryOnly, true);
  assert.match(String(appError.details?.hint), /Wi-Fi sync/);
  assert.equal(connectedDeviceId(), undefined);
});

test('a phone with no CoreDevice backend still dials its Wi-Fi sync entry, because usbmux is its only route', async () => {
  const { socketPath, connectedDeviceId } = await serveWifiSyncOnlyDevice();

  const appError = (await postThroughFakeUsbmux(socketPath, xctestPhone)) as AppError;

  assert.equal(appError.code, 'COMMAND_FAILED');
  assert.equal(appError.details?.usbmuxDeviceAttached, undefined);
  assert.equal(connectedDeviceId(), 552);
});

test('reports a missing XCTest-backed usbmux device as unattached', async () => {
  const socketPath = await createSocketPath(socketDirectories);
  // Result 2 is what the real daemon answers for an unknown DeviceID.
  await serveUsbmuxDevices(socketPath, [{ deviceId: 42, udid: DEVICE_UDID }], 2);

  const error = await postThroughFakeUsbmux(socketPath, xctestPhone);

  const appError = error as AppError;
  assert.equal(appError.code, 'DEVICE_NOT_FOUND');
  assert.equal(appError.details?.usbmuxDeviceAttached, false);
  assert.match(String(appError.details?.hint), /Connect the device by cable/);
});

test('reports a refused runner port as the runner not listening, not a cable problem', async () => {
  const socketPath = await createSocketPath(socketDirectories);
  // Result 3 is what the real daemon answers for a closed port on a live device.
  await serveUsbmuxDevices(socketPath, [{ deviceId: 42, udid: DEVICE_UDID }], 3);

  const error = await postThroughFakeUsbmux(socketPath, coreDevicePhone);

  const appError = error as AppError;
  assert.equal(appError.code, 'COMMAND_FAILED');
  assert.equal(appError.details?.usbmuxDeviceAttached, undefined);
  assert.match(appError.message, /not listening on the device port/);
  assert.doesNotMatch(String(appError.details?.hint), /cable/);
});

test.each([
  [
    'every listed device, over cable or Wi-Fi sync',
    `<key>DeviceList</key><array>
      <dict><key>DeviceID</key><integer>1</integer><key>Properties</key><dict>
        <key>ConnectionType</key><string>USB</string>
        <key>SerialNumber</key><string>${DEVICE_UDID}</string></dict></dict>
      <dict><key>DeviceID</key><integer>2</integer><key>Properties</key><dict>
        <key>ConnectionType</key><string>Network</string>
        <key>SerialNumber</key><string>00000000-0000000000000002</string></dict></dict>
    </array>`,
    [DEVICE_UDID, '00000000-0000000000000002'],
  ],
  ['no device', '<key>DeviceList</key><array/>', []],
])('the usbmuxd device list reports %s', async (_name, body, expected) => {
  assert.deepEqual(await readUdidsFrom(body), expected);
});

test.each([
  [
    'no device list',
    '<key>MessageType</key><string>Result</string><key>Number</key><integer>1</integer>',
  ],
  ['a device list that is not an array', '<key>DeviceList</key><string/>'],
  [
    'a device list only inside another value',
    '<key>X</key><dict><key>DeviceList</key><array/></dict>',
  ],
  [
    'an entry without a UDID',
    '<key>DeviceList</key><array><dict><key>DeviceID</key><integer>1</integer></dict></array>',
  ],
])('a usbmuxd answer with %s is a failed read', async (_name, body) => {
  await assert.rejects(readUdidsFrom(body), /readable device list/);
});

test('connecting and reading the usbmuxd device list share one time limit', async () => {
  const limitMs = 300;
  const connectMs = 100;
  const socketPath = await createSocketPath(socketDirectories);
  await createFakeUsbmuxd(openServers, socketPath, async (socket) => {
    await readPacket(socket);
  });
  const connect = vi.spyOn(net, 'createConnection').mockImplementation(() => {
    const socket = new net.Socket();
    setTimeout(() => socket.connect(socketPath), connectMs);
    return socket;
  });
  try {
    await assert.rejects(readUsbmuxDeviceUdids(socketPath, limitMs), (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.match(error.message, /Timed out reading/);
      assert.ok(Number(error.details?.timeoutMs) <= limitMs - connectMs / 2);
      return true;
    });
  } finally {
    connect.mockRestore();
  }
});

test('a missing usbmuxd socket and a cancelled read are failed reads', async () => {
  const socketPath = await createSocketPath(socketDirectories);
  await assert.rejects(readUsbmuxDeviceUdids(socketPath, 1_000), { code: 'ENOENT' });
  await assert.rejects(readUsbmuxDeviceUdids(socketPath, 1_000, AbortSignal.abort()), /cancel/i);
});

async function readUdidsFrom(body: string): Promise<string[]> {
  const socketPath = await createSocketPath(socketDirectories);
  await createFakeUsbmuxd(openServers, socketPath, async (socket) => {
    assert.match(await readPacket(socket), /<string>ListDevices<\/string>/);
    socket.end(buildPacket(`<plist><dict>${body}</dict></plist>`));
  });
  return await readUsbmuxDeviceUdids(socketPath, 1_000);
}
