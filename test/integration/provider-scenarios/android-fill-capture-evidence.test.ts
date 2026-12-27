import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { PassThrough } from 'node:stream';
import { test, vi } from 'vitest';
import {
  createAndroidAdbRoute,
  type AndroidAdbProcess,
  type AndroidAdbProvider,
} from '@agent-device/platform-android/mechanics';
import { ANDROID_IME_HELPER_FIXTURE_ARTIFACT } from '../../../src/__tests__/test-utils/android-ime-helper.ts';
import {
  ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
  trustedInstalledSnapshotHelperResult,
} from '../../../src/__tests__/test-utils/android-snapshot-helper.ts';
import {
  androidImeLifecycleAdbResult,
  createAndroidProviderShellState,
  updateAndroidProviderImeShellState,
} from './android-ime-lifecycle-world.ts';
import { assertRpcOk } from './assertions.ts';
import { PROVIDER_SCENARIO_ANDROID } from './fixtures.ts';
import { createProviderScenarioHarness, type ProviderScenarioHarness } from './harness.ts';

const APP = 'com.android.settings';
const AMOUNT = `${APP}:id/amount`;
const NOTE = `${APP}:id/note`;
const TIP = `${APP}:id/tip`;
const EDIT_TEXT = 'android.widget.EditText';
const SELECTION = { platform: 'android' as const, serial: PROVIDER_SCENARIO_ANDROID.id };
const UPPER = 100;
const LOWER = 300;
// The centre of whichever field is in the upper slot: where `amount` starts.
const POINT = ['195', '130'];
// A cold run transforms the daemon's lazily imported fill modules.
const SCENARIO_TIMEOUT_MS = 30_000;
// How far each post-input sample moves the clock. The 1.5 s verification deadline then admits
// exactly two samples, whether the fill is confirmed or refused, however busy the host is.
const SAMPLE_CLOCK_STEP_MS = 1_000;

// `immediate` is the fill's own no-idle-wait acquisition: one before dispatch, the rest after it.
const PRE_READ = 'capture:immediate';
const VERIFY = ['capture:immediate', 'capture:immediate'];

type Field = {
  id: string;
  className: string;
  text: string;
  top: number;
  focused: boolean;
  visible: boolean;
  /** Compose's childless role child: the snapshot publishes the field with this class. */
  composeRole?: string;
};

type Device = {
  /** Document order; the hidden duplicate shares `amount`'s identity and is never on screen. */
  fields: Field[];
  /** A passive label over `amount`, which the interactive presentation leaves out. */
  label: boolean;
  events: string[];
  afterCapture?: (command: string) => void;
  afterInput?: () => void;
  /** Which capture lacks cache-invalidation evidence; every other capture is fresh. */
  staleCapture?: 'pre-read';
};

type FillTarget = 'selector' | 'point' | 'ref';

const TARGETS: Array<{ target: FillTarget; resolution: string[] }> = [
  { target: 'selector', resolution: ['capture:full'] },
  { target: 'point', resolution: [] },
  // A ref resolves from the frame the preceding snapshot issued.
  { target: 'ref', resolution: [] },
];

test.each(TARGETS)(
  'Android $target fill clears a field that moves on input, proven by the pre-read identity',
  async ({ target, resolution }) => {
    await withFillScenario(createDevice(), async ({ daemon, device }) => {
      const positionals = await fillPositionals(daemon, target);
      device.afterInput = () => swapSlots(device);
      device.events.length = 0;

      assertRpcOk(await fill(daemon, [...positionals, '']));

      assert.deepEqual(device.events, [...resolution, PRE_READ, 'input', ...VERIFY]);
      assert.deepEqual(visibleFields(device), [
        { id: AMOUNT, text: '', top: LOWER, focused: true },
        { id: NOTE, text: 'memo', top: UPPER, focused: false },
      ]);
    });
  },
  SCENARIO_TIMEOUT_MS,
);

test.each(TARGETS)(
  'Android $target fill refuses the moved empty field when a hidden node shares its identity',
  async ({ target, resolution }) => {
    await withFillScenario(createDevice({ hiddenDuplicate: true }), async ({ daemon, device }) => {
      const presented = await daemon.client().capture.snapshot({
        interactiveOnly: true,
        ...SELECTION,
      });
      assert.equal(presented.nodes.filter((node) => node.identifier === AMOUNT).length, 1);
      const positionals = await fillPositionals(daemon, target);
      device.afterInput = () => swapSlots(device);
      device.events.length = 0;

      const response = await fill(daemon, [...positionals, '']);

      assert.equal(response.statusCode, 500, JSON.stringify(response.json));
      const error = response.json?.error?.data;
      assert.equal(error?.code, 'COMMAND_FAILED', JSON.stringify(response.json));
      const details = error?.details as Record<string, unknown>;
      assert.equal(details.failureReason, 'text_mismatch');
      assert.equal(details.dispatched, 'unknown');
      assert.deepEqual(device.events, [...resolution, PRE_READ, 'input', ...VERIFY]);
      assert.deepEqual(visibleFields(device), [
        { id: AMOUNT, text: '', top: LOWER, focused: true },
        { id: NOTE, text: 'memo', top: UPPER, focused: false },
      ]);
    });
  },
  SCENARIO_TIMEOUT_MS,
);

test(
  'Android selector fill acquires twice to resolve a node the interactive tree omits',
  async () => {
    await withFillScenario(createDevice({ label: true }), async ({ daemon, device }) => {
      device.events.length = 0;

      assertRpcOk(await fill(daemon, ['text="Total due"', '42']));

      assert.deepEqual(device.events, [
        'capture:full',
        'capture:full',
        PRE_READ,
        'input',
        ...VERIFY,
      ]);
      assert.deepEqual(
        visibleFields(device).map(({ id, text }) => [id, text]),
        [
          [AMOUNT, '42'],
          [NOTE, 'memo'],
        ],
      );
    });
  },
  SCENARIO_TIMEOUT_MS,
);

type ElementTarget = Exclude<FillTarget, 'point'>;

const DUPLICATES = [{ hiddenDuplicate: false }, { hiddenDuplicate: true }];

const MOVED_CASES: Array<{ target: ElementTarget; hiddenDuplicate: boolean }> = [
  { target: 'selector', hiddenDuplicate: false },
  { target: 'selector', hiddenDuplicate: true },
  { target: 'ref', hiddenDuplicate: false },
];

test.each(MOVED_CASES)(
  'Android $target fill refuses before input when the resolved field left the point (hidden duplicate: $hiddenDuplicate)',
  async ({ target, hiddenDuplicate }) => {
    await withFillScenario(createDevice({ hiddenDuplicate }), async ({ daemon, device }) => {
      const positionals = await elementPositionals(daemon, device, target);
      device.events.length = 0;

      const response = await fill(daemon, [...positionals, '42']);

      assert.equal(response.statusCode, 500, JSON.stringify(response.json));
      const error = response.json?.error?.data;
      assert.equal(error?.code, 'COMMAND_FAILED', JSON.stringify(response.json));
      const details = error?.details as Record<string, unknown>;
      assert.equal(details.reason, 'android_fill_target_moved');
      assert.equal(details.dispatched, 'no');
      // Selector resolution captures once; a ref resolves from the frame its snapshot issued.
      const resolution = target === 'selector' ? ['capture:full'] : [];
      assert.deepEqual(device.events, [...resolution, PRE_READ]);
      assert.deepEqual(
        device.fields.map(({ id, text }) => [id, text]),
        [[AMOUNT, 'old'], [NOTE, 'memo'], ...(hiddenDuplicate ? [[AMOUNT, 'recycled']] : [])],
      );
    });
  },
  SCENARIO_TIMEOUT_MS,
);

/** Changes after resolution that leave no visible node with `amount`'s identity at the point. */
const IDENTITY_LOST_CASES: Array<{ change: string; mutate: (device: Device) => void }> = [
  {
    change: 'the resolved field is gone and another field took the point',
    mutate: (device) => {
      // The view at the point rebinds to another field; nothing on screen is `amount` any more.
      for (const field of device.fields) if (field.id === AMOUNT) field.id = TIP;
    },
  },
  {
    change: 'a node with the same id but another class holds the point',
    mutate: (device) => {
      for (const field of device.fields) {
        if (field.id === AMOUNT) field.className = 'android.widget.AutoCompleteTextView';
      }
    },
  },
];

test.each(IDENTITY_LOST_CASES)(
  'Android selector fill refuses before input when $change',
  async ({ mutate }) => {
    await withFillScenario(createDevice(), async ({ daemon, device }) => {
      device.afterCapture = (command) => {
        if (command !== 'snapshot') return;
        device.afterCapture = undefined;
        mutate(device);
      };
      device.events.length = 0;

      const response = await fill(daemon, [`id="${AMOUNT}"`, '42']);

      assert.equal(response.statusCode, 500, JSON.stringify(response.json));
      const details = response.json?.error?.data?.details as Record<string, unknown>;
      assert.equal(details.reason, 'android_fill_target_moved');
      assert.equal(details.dispatched, 'no');
      assert.deepEqual(device.events, ['capture:full', PRE_READ]);
      assert.deepEqual(
        device.fields.map(({ text }) => text),
        ['old', 'memo'],
      );
    });
  },
  SCENARIO_TIMEOUT_MS,
);

test(
  'Android selector fill writes a Compose field the snapshot published with its role class',
  async () => {
    const device = createDevice();
    const amount = device.fields[0]!;
    amount.className = 'android.view.View';
    amount.composeRole = 'android.widget.Spinner';
    await withFillScenario(device, async ({ daemon }) => {
      const snapshot = await daemon
        .client()
        .capture.snapshot({ interactiveOnly: true, ...SELECTION });
      const published = snapshot.nodes.find((node) => node.identifier === AMOUNT);
      assert.equal(published?.type, 'android.widget.Spinner', JSON.stringify(snapshot.nodes));
      device.events.length = 0;

      const data = assertRpcOk(await fill(daemon, [`id="${AMOUNT}"`, '42']));

      assert.equal(data.targetIdentity, undefined, JSON.stringify(data));
      assert.deepEqual(device.events, ['capture:full', PRE_READ, 'input', ...VERIFY]);
      assert.deepEqual(
        device.fields.map(({ text }) => text),
        ['42', 'memo'],
      );
    });
  },
  SCENARIO_TIMEOUT_MS,
);

test(
  'Android selector fill reports a checked target without the unverified flag',
  async () => {
    await withFillScenario(createDevice(), async ({ daemon }) => {
      const data = assertRpcOk(await fill(daemon, [`id="${AMOUNT}"`, '42']));

      assert.equal(data.targetIdentity, undefined, JSON.stringify(data));
    });
  },
  SCENARIO_TIMEOUT_MS,
);

test(
  'Android selector fill runs but reports its target identity unverified when the pre-read is stale',
  async () => {
    await withFillScenario(createDevice(), async ({ daemon, device }) => {
      device.staleCapture = 'pre-read';

      const data = assertRpcOk(await fill(daemon, [`id="${AMOUNT}"`, '42']));

      assert.equal(data.targetIdentity, 'unverified', JSON.stringify(data));
      assert.deepEqual(visibleFields(device), [
        { id: AMOUNT, text: '42', top: UPPER, focused: true },
        { id: NOTE, text: 'memo', top: LOWER, focused: false },
      ]);
    });
  },
  SCENARIO_TIMEOUT_MS,
);

test.each(DUPLICATES)(
  'Android selector fill writes the resolved field that still holds the point (hidden duplicate: $hiddenDuplicate)',
  async ({ hiddenDuplicate }) => {
    await withFillScenario(createDevice({ hiddenDuplicate }), async ({ daemon, device }) => {
      device.events.length = 0;

      assertRpcOk(await fill(daemon, [`id="${AMOUNT}"`, '42']));

      assert.deepEqual(device.events, ['capture:full', PRE_READ, 'input', ...VERIFY]);
      assert.deepEqual(visibleFields(device), [
        { id: AMOUNT, text: '42', top: UPPER, focused: true },
        { id: NOTE, text: 'memo', top: LOWER, focused: false },
      ]);
    });
  },
  SCENARIO_TIMEOUT_MS,
);

test(
  'Android point fill writes whichever field holds the point',
  async () => {
    await withFillScenario(createDevice(), async ({ daemon, device }) => {
      swapSlots(device);
      device.events.length = 0;

      assertRpcOk(await fill(daemon, [...POINT, '42']));

      assert.deepEqual(device.events, [PRE_READ, 'input', ...VERIFY]);
      assert.deepEqual(visibleFields(device), [
        { id: AMOUNT, text: 'old', top: LOWER, focused: false },
        { id: NOTE, text: '42', top: UPPER, focused: true },
      ]);
    });
  },
  SCENARIO_TIMEOUT_MS,
);

/** Runs a fill on a clock that only the scenario's post-input samples move. */
async function fill(daemon: ProviderScenarioHarness, positionals: string[]) {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    return await daemon.callCommand('fill', positionals, SELECTION);
  } finally {
    vi.useRealTimers();
  }
}

async function fillPositionals(
  daemon: ProviderScenarioHarness,
  target: FillTarget,
): Promise<string[]> {
  if (target === 'point') return POINT;
  if (target === 'selector') return [`id="${AMOUNT}"`];
  const snapshot = await daemon.client().capture.snapshot({ interactiveOnly: true, ...SELECTION });
  const amount = snapshot.nodes.find((node) => node.identifier === AMOUNT);
  assert.ok(amount, JSON.stringify(snapshot.nodes));
  return [`@${amount.ref}`];
}

/** Resolves `amount`, then the two visible fields trade places before the fill reads the point. */
async function elementPositionals(
  daemon: ProviderScenarioHarness,
  device: Device,
  target: ElementTarget,
): Promise<string[]> {
  if (target === 'selector') {
    device.afterCapture = (command) => {
      if (command !== 'snapshot') return;
      device.afterCapture = undefined;
      swapSlots(device);
    };
    return [`id="${AMOUNT}"`];
  }
  const snapshot = await daemon.client().capture.snapshot({ interactiveOnly: true, ...SELECTION });
  const amount = snapshot.nodes.find((node) => node.identifier === AMOUNT);
  assert.ok(amount, JSON.stringify(snapshot.nodes));
  swapSlots(device);
  return [`@${amount.ref}`];
}

function createDevice(options: { hiddenDuplicate?: boolean; label?: boolean } = {}): Device {
  const field = (id: string, text: string, top: number, visible = true): Field => ({
    id,
    className: EDIT_TEXT,
    text,
    top,
    visible,
    focused: false,
  });
  return {
    fields: [
      field(AMOUNT, 'old', UPPER),
      field(NOTE, 'memo', LOWER),
      ...(options.hiddenDuplicate ? [field(AMOUNT, 'recycled', 480, false)] : []),
    ],
    label: options.label === true,
    events: [],
  };
}

/** The two visible fields trade places, so the other one now holds the original point. */
function swapSlots(device: Device): void {
  for (const field of device.fields) {
    if (field.visible) field.top = field.top === UPPER ? LOWER : UPPER;
  }
}

function visibleFields(device: Device): Array<Pick<Field, 'id' | 'text' | 'top' | 'focused'>> {
  return device.fields.flatMap(({ id, text, top, focused, visible }) =>
    visible ? [{ id, text, top, focused }] : [],
  );
}

function hierarchyXml(device: Device): string {
  const fields = device.fields.map((field) => {
    const bounds = `[20,${field.top}][370,${field.top + 60}]`;
    const attrs = `class="${field.className}" resource-id="${field.id}" package="${APP}" text="${field.text}" bounds="${bounds}" clickable="true" enabled="true" focusable="true" focused="${field.focused}" password="false" visible-to-user="${field.visible}"`;
    if (!field.composeRole) return `<node ${attrs} />`;
    const role = `<node class="${field.composeRole}" package="${APP}" bounds="${bounds}" enabled="true" visible-to-user="${field.visible}" />`;
    return `<node ${attrs}>${role}</node>`;
  });
  const label = device.label
    ? [
        `<node class="android.widget.TextView" package="${APP}" text="Total due" bounds="[40,115][200,145]" enabled="true" visible-to-user="true" />`,
      ]
    : [];
  return [
    '<hierarchy rotation="0">',
    `<node window-index="0" window-type="1" window-layer="1" window-active="true" window-focused="true" class="android.widget.FrameLayout" package="${APP}" bounds="[0,0][390,600]" enabled="true" visible-to-user="true">`,
    ...fields,
    ...label,
    '</node>',
    '</hierarchy>',
  ].join('');
}

async function withFillScenario(
  device: Device,
  run: (scenario: { daemon: ProviderScenarioHarness; device: Device }) => Promise<void>,
): Promise<void> {
  // The device's lease route: every request of the scenario reaches the device through it, so
  // the helper session one request starts serves the next.
  const route = createAndroidAdbRoute();
  const daemon = await createProviderScenarioHarness({
    androidAdbProvider: () => ({ ...createAdbProvider(device), route }),
    deviceInventoryProvider: async () => [PROVIDER_SCENARIO_ANDROID],
  });
  try {
    await daemon.client().apps.open({ app: 'settings', ...SELECTION });
    await run({ daemon, device });
  } finally {
    await daemon.close();
  }
}

function createAdbProvider(device: Device): AndroidAdbProvider {
  const ime = createAndroidProviderShellState();
  return {
    snapshotHelperArtifact: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
    imeHelperArtifact: ANDROID_IME_HELPER_FIXTURE_ARTIFACT,
    exec: async (received) => {
      const args = [...received];
      const key = args.join(' ');
      // Any acquisition or input outside the helper session shows up in the event list.
      if (key.startsWith('shell am instrument ')) device.events.push('capture:one-shot');
      if (key.startsWith('shell input ')) device.events.push(key);
      updateAndroidProviderImeShellState(args, ime);
      return (
        trustedInstalledSnapshotHelperResult(args) ??
        androidImeLifecycleAdbResult(key, args, ime) ??
        ok(adbStdout(key))
      );
    },
    spawn: (args) => startHelperSession(device, args),
  };
}

function adbStdout(key: string): string {
  if (key === 'shell getprop sys.boot_completed') return '1\n';
  if (key.startsWith('shell dumpsys window')) {
    return `mCurrentFocus=Window{42 u0 ${APP}/.Settings}\n`;
  }
  return '';
}

function ok(stdout: string) {
  return { stdout, stderr: '', exitCode: 0 };
}

const HELPER_PROTOCOL = 'android-snapshot-helper-v1';
const SESSION_SECRET = 'ab'.repeat(32);

/** The persistent helper session: the route that carries the pre-read into fill verification. */
function startHelperSession(device: Device, args: readonly string[]): AndroidAdbProcess {
  const socketName = args[args.indexOf('sessionSocket') + 1]!;
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    killed: false,
    kill: () => {
      child.killed = true;
      server.close(exit);
      return true;
    },
  });
  const exit = () => {
    child.exitCode = 0;
    child.emit('exit', 0, null);
    child.emit('close', 0, null);
  };
  const server = net.createServer((socket) => {
    onProvenCommand(socket, (command) => {
      const [name = '', requestId = '', payload = ''] = command.split(' ');
      socket.end(answerSessionCommand(device, { name, requestId, payload }));
      if (name === 'quit') server.close(exit);
    });
  });
  server.listen(Number(/\d+$/.exec(socketName)![0]), '127.0.0.1', () => {
    child.stdout.write(
      [
        `INSTRUMENTATION_STATUS: agentDeviceProtocol=${HELPER_PROTOCOL}`,
        'INSTRUMENTATION_STATUS: sessionCommands=input,snapshot-immediate',
        `INSTRUMENTATION_STATUS: sessionSecret=${SESSION_SECRET}`,
        `INSTRUMENTATION_STATUS: sessionSocket=${socketName}`,
        'INSTRUMENTATION_STATUS: sessionReady=true',
        'INSTRUMENTATION_STATUS_CODE: 2',
        '',
      ].join('\n'),
    );
  });
  return child;
}

/** The helper's side of the handshake: prove the secret, then take one command line. */
function onProvenCommand(socket: net.Socket, onCommand: (command: string) => void): void {
  const serverNonce = randomBytes(32).toString('hex');
  const lines: string[] = [];
  let buffered = '';
  socket.on('data', (chunk) => {
    const parts = (buffered + chunk.toString('utf8')).split('\n');
    buffered = parts.pop()!;
    for (const line of parts) {
      lines.push(line);
      if (lines.length === 1) {
        const proof = createHmac('sha256', Buffer.from(SESSION_SECRET, 'hex'))
          .update(`agent-device-session-server|${line}${serverNonce}`)
          .digest('hex');
        socket.write(`${serverNonce} ${proof}\n`);
      }
      // Line two is the client's proof; this fake trusts it.
      if (lines.length === 3) onCommand(line.trim());
    }
  });
}

function answerSessionCommand(
  device: Device,
  command: { name: string; requestId: string; payload: string },
): string {
  const respond = (headers: Record<string, string>, body = '') =>
    `${Object.entries({
      agentDeviceProtocol: HELPER_PROTOCOL,
      outputFormat: 'uiautomator-xml',
      requestId: command.requestId,
      ok: 'true',
      byteLength: String(Buffer.byteLength(body)),
      ...headers,
    })
      .map(([key, value]) => `${key}=${value}`)
      .join('\n')}\n\n${body}`;
  if (command.name === 'quit') return respond({});
  if (command.name === 'input') {
    receiveFill(device, JSON.parse(Buffer.from(command.payload, 'base64').toString('utf8')));
    return respond({});
  }
  assert.match(command.name, /^snapshot(-immediate)?$/);
  if (device.events.includes('input')) vi.setSystemTime(Date.now() + SAMPLE_CLOCK_STEP_MS);
  device.events.push(command.name === 'snapshot' ? 'capture:full' : 'capture:immediate');
  const stale =
    device.staleCapture === 'pre-read' &&
    command.name === 'snapshot-immediate' &&
    !device.events.includes('input');
  const xml = hierarchyXml(device);
  device.afterCapture?.(command.name);
  // The completeness facts the fill's identity proof requires.
  return respond(
    {
      rootPresent: 'true',
      cacheInvalidated: stale ? 'false' : 'true',
      truncated: 'false',
      missingRootWindowTypes: '',
      captureMode: 'interactive-windows',
      windowCount: '1',
    },
    xml,
  );
}

function receiveFill(
  device: Device,
  input: { kind: string; x: number; y: number; text: string },
): void {
  assert.equal(input.kind, 'fill');
  device.events.push('input');
  const hit = device.fields.find(
    (field) => field.visible && input.y >= field.top && input.y < field.top + 60,
  );
  assert.ok(hit, `no field at ${input.x},${input.y}`);
  for (const field of device.fields) field.focused = field === hit;
  hit.text = input.text;
  device.afterInput?.();
}
