import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { VegaTvRemoteKey } from '@agent-device/contracts/tv-remote';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { VegaToolProvider } from '@agent-device/contracts/vega-tool-provider';
import { AppError } from '@agent-device/kernel/errors';
import { assertRpcError, assertRpcOk } from './assertions.ts';
import { createProviderScenarioHarness, withProviderScenarioResource } from './harness.ts';

const VEGA_TV: DeviceInfo = {
  platform: 'vega',
  id: 'VirtualDevice',
  name: 'Vega Virtual Device (VirtualDevice)',
  kind: 'emulator',
  target: 'tv',
  booted: true,
};

const APP_ID = 'com.example.vega.main';
const SELECTION = { platform: 'vega', target: 'tv', serial: VEGA_TV.id } as const;

const FIELD_TOOLKIT_ID = 7;
const CLEAR_KEY = { x: 1000, y: 700, width: 200, height: 80 } as const;

const FORM = `<window x="0" y="0" width="1920" height="1080" id="1">
<child x="100" y="400" width="800" height="100" id="70" focusable="true" test_id="name-field">
<child x="120" y="410" width="760" height="80" id="${FIELD_TOOLKIT_ID}" editable="true" focusable="true" role="edit"/>
</child>
</window>`;
const KEYBOARD = `<app appName="com.example.keyboard"><window x="500" y="200" width="900" height="600">
<child x="1000" y="700" width="400" height="80" id="99" focusable="true" test_id="key_Done"/>
<child x="${CLEAR_KEY.x}" y="${CLEAR_KEY.y}" width="${CLEAR_KEY.width}" height="${CLEAR_KEY.height}" id="98" clickable="true" focusable="true" test_id="key_Clear"/></window></app>`;
/** A keyboard that shows Done but no Clear key, which is what makes `fill` fall back to deleting. */
const KEYBOARD_WITHOUT_CLEAR = `<app appName="com.example.keyboard"><window x="500" y="200" width="900" height="600">
<child x="1000" y="700" width="400" height="80" id="99" focusable="true" test_id="key_Done"/></window></app>`;

/** What the scripted device did, in the order it was asked to do it. */
type VegaIntent =
  | { intent: 'toolkit'; method: string; params: unknown }
  | { intent: 'sendText'; text: string; holdShift: boolean }
  | { intent: 'pressRemote'; key: VegaTvRemoteKey }
  | { intent: 'pressDelete'; repeat: number }
  | { intent: 'touch'; x: number; y: number };

/** What the device refuses to do, which is what each refusal scenario checks the fill reacts to. */
type VegaFault = 'none' | 'focus-never-lands' | 'keyboard-never-opens' | 'no-text-route';

/** How the scripted keyboard answers, so a scenario can withhold one part of it. */
type VegaScript = Readonly<{
  fault?: VegaFault;
  /** Whether the keyboard the device shows carries its own Clear key. */
  hasClearKey?: boolean;
}>;

/**
 * A Vega TV whose Automation Toolkit answers one form: focusing the field opens the system keyboard, Select
 * opens it when focus alone does not, and Back closes it — as on the device. `script` withholds one of those.
 */
function scriptedVegaTv(script: VegaScript = {}) {
  const fault = script.fault ?? 'none';
  const hasClearKey = script.hasClearKey ?? true;
  const intents: VegaIntent[] = [];
  let isKeyboardOpen = false;
  let isFieldFocused = false;
  const ok = (stdout = '') => ({ stdout, stderr: '', exitCode: 0 });
  const form = () =>
    isFieldFocused
      ? FORM.replace(` id="${FIELD_TOOLKIT_ID}"`, ` id="${FIELD_TOOLKIT_ID}" focused="true"`)
      : FORM;
  const pageSource = () =>
    `<root><app appName="${APP_ID}">${form()}</app>${
      isKeyboardOpen ? (hasClearKey ? KEYBOARD : KEYBOARD_WITHOUT_CLEAR) : ''
    }</root>`;
  const provider: VegaToolProvider = {
    isAvailable: async () => true,
    version: async () => ok(),
    listDevices: async () => ok(),
    checkConnected: async () => ok(),
    launchApp: async () => ok(),
    terminateApp: async () => ok(),
    pressRemote: async (_deviceId, key) => {
      intents.push({ intent: 'pressRemote', key });
      if (key === 'KEY_BACK') isKeyboardOpen = false;
      if (key === 'KEY_ENTER' && fault !== 'keyboard-never-opens') isKeyboardOpen = true;
      return ok();
    },
    pressDelete: async (_deviceId, repeat) => {
      intents.push({ intent: 'pressDelete', repeat });
      return ok();
    },
    callToolkit: async (_deviceId, request) => {
      const { method, params } = JSON.parse(request) as { method: string; params: unknown };
      if (method === 'getPageSource') {
        return ok(JSON.stringify({ jsonrpc: '2.0', id: 1, result: pageSource() }));
      }
      if (method === 'findObject') {
        return ok(JSON.stringify({ jsonrpc: '2.0', id: 1, result: isKeyboardOpen ? 99 : 0 }));
      }
      if (method === 'getAttributes') {
        const isAskedField = (params as { id?: unknown }).id === FIELD_TOOLKIT_ID;
        return ok(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: { focused: isAskedField && isFieldFocused },
          }),
        );
      }
      intents.push({ intent: 'toolkit', method, params });
      if (method === 'setFocus') {
        isFieldFocused = fault !== 'focus-never-lands';
        if (fault === 'none') isKeyboardOpen = true;
      }
      return ok(JSON.stringify({ jsonrpc: '2.0', id: 1, result: true }));
    },
    requireTextRoute: async (deviceId) => {
      if (fault !== 'no-text-route') return;
      throw new AppError(
        'UNSUPPORTED_OPERATION',
        'Text entry on this Vega device needs a vda shell, and none reaches it.',
        { reason: 'vega-text-needs-vda-shell', deviceId },
      );
    },
    sendText: async (_deviceId, text, { holdShift }) => {
      intents.push({ intent: 'sendText', text, holdShift });
      return ok();
    },
    touch: async (_deviceId, { x, y }) => {
      intents.push({ intent: 'touch', x, y });
      return ok();
    },
  };
  return { provider, intents };
}

function fillOnVega(tv: ReturnType<typeof scriptedVegaTv>) {
  return withProviderScenarioResource(
    async () =>
      await createProviderScenarioHarness({
        vegaToolProvider: () => tv.provider,
        deviceInventoryProvider: async () => [VEGA_TV],
      }),
    async (daemon) => {
      assertRpcOk(await daemon.callCommand('open', [APP_ID], SELECTION));

      const snapshot = assertRpcOk<{ nodes: Array<{ ref: string; identifier?: string }> }>(
        await daemon.callCommand('snapshot', [], { ...SELECTION, snapshotInteractiveOnly: true }),
      );
      const ref = snapshot.nodes.find((node) => node.identifier === 'name-field')?.ref;

      return await daemon.callCommand('fill', [`@${ref}`, 'hi'], SELECTION);
    },
  );
}

test('fill through the daemon clears the field before typing, since send_text appends', async () => {
  const tv = scriptedVegaTv();

  await fillOnVega(tv);

  assert.deepEqual(tv.intents, [
    { intent: 'toolkit', method: 'setFocus', params: { id: FIELD_TOOLKIT_ID } },
    {
      intent: 'touch',
      x: CLEAR_KEY.x + CLEAR_KEY.width / 2,
      y: CLEAR_KEY.y + CLEAR_KEY.height / 2,
    },
    { intent: 'sendText', text: 'hi', holdShift: false },
  ]);
});

test('fill refuses when the field never takes focus, and types nothing', async () => {
  const tv = scriptedVegaTv({ fault: 'focus-never-lands' });

  assertRpcError(
    await fillOnVega(tv),
    500,
    'COMMAND_FAILED',
    /did not take focus on the Vega device/,
  );

  assert.deepEqual(
    tv.intents.filter(({ intent }) => intent === 'sendText' || intent === 'pressDelete'),
    [],
    `nothing was typed or deleted: ${JSON.stringify(tv.intents)}`,
  );
});

test('fill refuses when the keyboard never opens, and types nothing', async () => {
  const tv = scriptedVegaTv({ fault: 'keyboard-never-opens' });

  assertRpcError(
    await fillOnVega(tv),
    500,
    'COMMAND_FAILED',
    /keyboard did not open for the fill field/,
  );

  assert.deepEqual(
    tv.intents.filter(
      ({ intent }) => intent === 'sendText' || intent === 'pressDelete' || intent === 'touch',
    ),
    [],
    `nothing was typed, deleted or cleared: ${JSON.stringify(tv.intents)}`,
  );
  assert.ok(
    tv.intents.some(({ intent }) => intent === 'pressRemote'),
    'fill pressed Select before refusing',
  );
});
test('fill refuses text no vda shell can carry before it focuses, clears or types', async () => {
  const tv = scriptedVegaTv({ fault: 'no-text-route' });

  const response = await fillOnVega(tv);

  const error = assertRpcError(response, 500, 'UNSUPPORTED_OPERATION', /needs a vda shell/);
  assert.equal((error.details as { dispatched?: unknown } | undefined)?.dispatched, 'no');
  assert.deepEqual(tv.intents, [], `the field was left untouched: ${JSON.stringify(tv.intents)}`);
});

test('fill deletes in one burst when the keyboard shows no Clear key', async () => {
  const tv = scriptedVegaTv({ hasClearKey: false });

  await fillOnVega(tv);

  const deletes = tv.intents.filter(
    (intent): intent is Extract<VegaIntent, { intent: 'pressDelete' }> =>
      intent.intent === 'pressDelete',
  );
  assert.equal(
    deletes.length,
    1,
    `one burst, not one command per press: ${JSON.stringify(tv.intents)}`,
  );
  assert.deepEqual(
    tv.intents.filter(({ intent }) => intent === 'touch'),
    [],
    'no Clear key was touched',
  );
  assert.equal(tv.intents.at(-1)?.intent, 'sendText');

  // why: a press costs ~0.3s on the device, so the burst is capped to keep a fill inside a request
  const repeat = deletes[0]!.repeat;
  assert.ok(
    Number.isInteger(repeat) && repeat > 0 && repeat * 300 < 30_000,
    `${repeat} deletes must fit the 30s device command timeout`,
  );
});
