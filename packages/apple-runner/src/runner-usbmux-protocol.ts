import { AppError, createRequestCanceledError } from '@agent-device/kernel/errors';
import net, { type Socket } from 'node:net';
import { escapeXmlTextAndAttribute, parseXmlDocumentSync, type XmlNode } from '@agent-device/xml';
import { Deadline } from './host.ts';

const USBMUX_HEADER_BYTES = 16;
const USBMUX_PROTOCOL_VERSION = 1;
const USBMUX_MESSAGE_PLIST = 8;
const USBMUX_MAX_PACKET_BYTES = 4 * 1024 * 1024;
/**
 * usbmuxd `Connect` result codes, confirmed against the daemon on macOS 15:
 * connecting to a closed port on an attached device answers 3, and connecting
 * with a DeviceID usbmuxd does not know answers 2.
 */
const USBMUX_RESULT_OK = 0;
const USBMUX_RESULT_BAD_DEVICE = 2;
const USBMUX_RESULT_CONNECTION_REFUSED = 3;

const USBMUX_DEVICE_UNATTACHED_HINT =
  'Connect the device by cable, trust this Mac, keep it unlocked, and retry.';
/**
 * Published with the unattached verdict when the device was listed, but only over its Wi-Fi sync
 * entry. It names the toggle that created the entry, because that is the lever a reader has.
 */
const USBMUX_NETWORK_ENTRY_ONLY_HINT =
  'This device is listed in usbmuxd only through its Wi-Fi sync entry ("Show this iPhone when on Wi-Fi"), which does not serve runner commands. The command uses the CoreDevice tunnel instead; leave the tunnel reachable, or connect the device by cable.';

/**
 * The one usbmux entry a command may use for one device.
 *
 * A Wi-Fi sync ("Network") entry dials the phone over its link-local Wi-Fi address, where the
 * runner's listener refuses the incoming connection (#4107). It is therefore a route only for a
 * device that owns nothing else: a CoreDevice-backed device reaches the same runner over its
 * CoreDevice tunnel, and a cabled phone is reached through its USB entry.
 */
export type UsbmuxDeviceRoute = Readonly<{
  udid: string;
  /** True when the device has no CoreDevice tunnel, so a Wi-Fi sync entry is its only usbmux route. */
  acceptsNetworkEntry: boolean;
}>;

export async function openUsbmuxRunnerSocket(
  socketPath: string,
  route: UsbmuxDeviceRoute,
  port: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Socket> {
  const deadline = Deadline.fromTimeoutMs(timeoutMs);
  const deviceId = await resolveUsbmuxDeviceId(socketPath, route, deadline.remainingMs(), signal);
  return await openUsbmuxDeviceSocket(
    socketPath,
    route.udid,
    deviceId,
    port,
    deadline.remainingMs(),
    signal,
  );
}

async function resolveUsbmuxDeviceId(
  socketPath: string,
  route: UsbmuxDeviceRoute,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<number> {
  const xml = await requestUsbmuxDeviceList(socketPath, timeoutMs, signal);
  const selection = selectUsbmuxDevice(xml, route.udid, route.acceptsNetworkEntry);
  if (selection.deviceId !== undefined) return selection.deviceId;
  throw buildUsbmuxNoRouteError(route.udid, selection.networkEntryOnly);
}

/** Every UDID usbmuxd lists, over cable or Wi-Fi sync. An answer that is not a readable list rejects. */
export async function readUsbmuxDeviceUdids(
  socketPath: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string[]> {
  const xml = await requestUsbmuxDeviceList(socketPath, timeoutMs, signal);
  const answer = parseXmlDocumentSync(xml)
    .find((node) => node.name === 'plist')
    ?.children.find((node) => node.name === 'dict');
  const list = answer && readDictEntry(answer, 'DeviceList');
  const devices = list?.name === 'array' ? list.children.map(readListedDevice) : [undefined];
  return devices.map((device) => {
    if (device) return device.udid;
    throw new AppError('COMMAND_FAILED', 'usbmuxd did not answer with a readable device list');
  });
}

async function requestUsbmuxDeviceList(
  socketPath: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  const deadline = Deadline.fromTimeoutMs(timeoutMs);
  const socket = await connectUsbmuxd(socketPath, deadline.remainingMs(), signal);
  try {
    await writePlistPacket(socket, 1, buildPlistMessage('ListDevices'));
    const packet = await readUsbmuxPacket(socket, deadline.remainingMs(), signal);
    return packet.payload.toString('utf8');
  } finally {
    socket.destroy();
  }
}

/**
 * The verdict for a device usbmuxd listed but cannot carry: no entry at all, or only the Wi-Fi sync
 * entry this device must not use. Both are the same typed verdict — usbmux is not this command's
 * route — so the caller's existing CoreDevice-tunnel fallback runs instead of retrying usbmux.
 */
function buildUsbmuxNoRouteError(udid: string, networkEntryOnly: boolean): AppError {
  return new AppError('DEVICE_NOT_FOUND', 'iOS device is not available through usbmux', {
    deviceId: udid,
    backend: 'xctest',
    // Discriminator for the usbmux-first route: usbmuxd answered and the
    // device is simply not attached by cable, so a CoreDevice-backed device
    // can fall back to its network tunnel instead of retrying this transport.
    usbmuxDeviceAttached: false,
    ...(networkEntryOnly ? { usbmuxNetworkEntryOnly: true } : {}),
    hint: networkEntryOnly ? USBMUX_NETWORK_ENTRY_ONLY_HINT : USBMUX_DEVICE_UNATTACHED_HINT,
  });
}

async function openUsbmuxDeviceSocket(
  socketPath: string,
  udid: string,
  deviceId: number,
  port: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Socket> {
  const socket = await connectUsbmuxd(socketPath, timeoutMs, signal);
  try {
    await writePlistPacket(
      socket,
      2,
      buildPlistMessage('Connect', {
        DeviceID: deviceId,
        PortNumber: hostToNetworkPort(port),
      }),
    );
    const packet = await readUsbmuxPacket(socket, timeoutMs, signal);
    const result = readPlistInteger(packet.payload.toString('utf8'), 'Number');
    if (result !== USBMUX_RESULT_OK) {
      throw buildUsbmuxConnectError({ result, udid, deviceId, port });
    }
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

async function connectUsbmuxd(
  socketPath: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Socket> {
  requireTimeRemaining(timeoutMs, 'connect to usbmuxd');
  if (signal?.aborted) throw createRequestCanceledError();
  return await new Promise<Socket>((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let settled = false;
    const timer = setTimeout(() => {
      finish(
        new AppError('COMMAND_FAILED', 'Timed out connecting to usbmuxd', {
          backend: 'xctest',
          socketPath,
          timeoutMs,
        }),
      );
    }, timeoutMs);
    const onConnect = () => finish();
    const onError = (error: Error) => finish(error);
    const onAbort = () => finish(createRequestCanceledError());
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off('connect', onConnect);
      socket.off('error', onError);
      signal?.removeEventListener('abort', onAbort);
      if (error) {
        socket.destroy();
        reject(error);
      } else {
        resolve(socket);
      }
    };
    socket.once('connect', onConnect);
    socket.once('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function writePlistPacket(socket: Socket, tag: number, payload: string): Promise<void> {
  const body = Buffer.from(payload, 'utf8');
  const packet = Buffer.alloc(USBMUX_HEADER_BYTES + body.length);
  packet.writeUInt32LE(packet.length, 0);
  packet.writeUInt32LE(USBMUX_PROTOCOL_VERSION, 4);
  packet.writeUInt32LE(USBMUX_MESSAGE_PLIST, 8);
  packet.writeUInt32LE(tag, 12);
  body.copy(packet, USBMUX_HEADER_BYTES);
  if (socket.write(packet)) return;
  await new Promise<void>((resolve, reject) => {
    socket.once('drain', resolve);
    socket.once('error', reject);
  });
}

async function readUsbmuxPacket(
  socket: Socket,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ payload: Buffer }> {
  requireTimeRemaining(timeoutMs, 'read usbmuxd response');
  if (signal?.aborted) throw createRequestCanceledError();
  return await new Promise<{ payload: Buffer }>((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    let settled = false;
    const timer = setTimeout(
      () =>
        finish(
          new AppError('COMMAND_FAILED', 'Timed out reading usbmuxd response', {
            backend: 'xctest',
            timeoutMs,
          }),
        ),
      timeoutMs,
    );
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < USBMUX_HEADER_BYTES) return;
      const packetBytes = buffer.readUInt32LE(0);
      if (packetBytes < USBMUX_HEADER_BYTES || packetBytes > USBMUX_MAX_PACKET_BYTES) {
        finish(new AppError('COMMAND_FAILED', 'Invalid usbmuxd response length'));
        return;
      }
      if (buffer.length < packetBytes) return;
      finish(undefined, { payload: buffer.subarray(USBMUX_HEADER_BYTES, packetBytes) });
    };
    const onError = (error: Error) => finish(error);
    const onClose = () =>
      finish(new AppError('COMMAND_FAILED', 'usbmuxd closed the connection unexpectedly'));
    const onAbort = () => finish(createRequestCanceledError());
    const finish = (error?: Error, packet?: { payload: Buffer }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
      signal?.removeEventListener('abort', onAbort);
      socket.pause();
      if (error) reject(error);
      else resolve(packet as { payload: Buffer });
    };
    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
    signal?.addEventListener('abort', onAbort, { once: true });
    socket.resume();
  });
}

function buildPlistMessage(
  messageType: string,
  fields: Record<string, string | number> = {},
): string {
  const entries: Array<[string, string | number]> = [
    ['BundleID', 'com.callstack.agent-device'],
    ['ClientVersionString', 'agent-device'],
    ['MessageType', messageType],
    ['ProgName', 'agent-device'],
    ['kLibUSBMuxVersion', 3],
    ...Object.entries(fields),
  ];
  const body = entries
    .map(([key, value]) =>
      typeof value === 'number'
        ? `<key>${escapeXmlTextAndAttribute(key)}</key><integer>${value}</integer>`
        : `<key>${escapeXmlTextAndAttribute(key)}</key><string>${escapeXmlTextAndAttribute(value)}</string>`,
    )
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>${body}</dict></plist>`;
}

const USBMUX_CONNECTION_TYPE_NETWORK = 'Network';

/**
 * Picks the entry to dial among the list's entries for `udid`: the USB entry when there is one,
 * otherwise the first usable non-USB entry. A Network entry is usable only for a device that owns no
 * CoreDevice tunnel, and a rejected one is reported so the refusal can name it.
 */
function selectUsbmuxDevice(
  xml: string,
  udid: string,
  acceptsNetworkEntry: boolean,
): { deviceId: number | undefined; networkEntryOnly: boolean } {
  let fallback: number | undefined;
  let sawRejectedNetworkEntry = false;
  for (const node of walkXmlNodes(parseXmlDocumentSync(xml))) {
    const device = readListedDevice(node);
    if (device?.udid !== udid) continue;
    const connectionType = readDictEntry(
      readDictEntry(node, 'Properties')!,
      'ConnectionType',
    )?.text;
    if (connectionType === 'USB') return { deviceId: device.id, networkEntryOnly: false };
    if (connectionType === USBMUX_CONNECTION_TYPE_NETWORK && !acceptsNetworkEntry) {
      sawRejectedNetworkEntry = true;
      continue;
    }
    fallback ??= device.id;
  }
  return {
    deviceId: fallback,
    networkEntryOnly: fallback === undefined && sawRejectedNetworkEntry,
  };
}

function readListedDevice(node: XmlNode): { udid: string; id: number } | undefined {
  if (node.name !== 'dict') return undefined;
  const properties = readDictEntry(node, 'Properties');
  if (properties?.name !== 'dict') return undefined;
  const udid = readDictEntry(properties, 'SerialNumber')?.text;
  const id = Number(readDictEntry(node, 'DeviceID')?.text);
  if (!udid || !Number.isSafeInteger(id) || id <= 0) return undefined;
  return { udid, id };
}

function readPlistInteger(xml: string, key: string): number | undefined {
  for (const node of walkXmlNodes(parseXmlDocumentSync(xml))) {
    if (node.name !== 'dict') continue;
    const value = readDictEntry(node, key);
    if (value?.name !== 'integer') continue;
    const parsed = Number(value.text);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  return undefined;
}

function readDictEntry(dict: XmlNode, key: string): XmlNode | undefined {
  for (let index = 0; index < dict.children.length - 1; index += 1) {
    const entry = dict.children[index];
    if (entry?.name === 'key' && entry.text === key) return dict.children[index + 1];
  }
  return undefined;
}

function* walkXmlNodes(nodes: readonly XmlNode[]): Generator<XmlNode> {
  for (const node of nodes) {
    yield node;
    yield* walkXmlNodes(node.children);
  }
}

/**
 * A device usbmuxd no longer knows is the same verdict as one missing from
 * `ListDevices` — it must reach the unattached path so a CoreDevice device can
 * fall back to its network tunnel, rather than failing with a cable hint while
 * Wi-Fi is available. A refused port means the opposite: the device is there
 * and only the runner is not listening yet.
 */
function buildUsbmuxConnectError(params: {
  result: number | undefined;
  udid: string;
  deviceId: number;
  port: number;
}): AppError {
  const { result, udid, deviceId, port } = params;
  if (result === USBMUX_RESULT_BAD_DEVICE) {
    return new AppError('DEVICE_NOT_FOUND', 'iOS device is no longer available through usbmux', {
      deviceId: udid,
      backend: 'xctest',
      usbmuxDeviceAttached: false,
      usbmuxResult: result,
      hint: USBMUX_DEVICE_UNATTACHED_HINT,
    });
  }
  if (result === USBMUX_RESULT_CONNECTION_REFUSED) {
    return new AppError('COMMAND_FAILED', 'XCTest runner is not listening on the device port', {
      backend: 'xctest',
      deviceId,
      port,
      usbmuxResult: result,
      hint: 'The device is reachable but nothing is bound to the runner port yet; this resolves once the runner finishes starting.',
    });
  }
  return new AppError('COMMAND_FAILED', 'Failed to connect to XCTest runner through usbmux', {
    backend: 'xctest',
    deviceId,
    port,
    usbmuxResult: result,
    hint: 'Keep the device connected by cable and unlocked, then retry.',
  });
}

function hostToNetworkPort(port: number): number {
  return ((port & 0xff) << 8) | ((port >>> 8) & 0xff);
}

function requireTimeRemaining(timeoutMs: number, action: string): void {
  if (timeoutMs > 0) return;
  throw new AppError('COMMAND_FAILED', `No time remaining to ${action}`, {
    backend: 'xctest',
    timeoutMs,
  });
}
