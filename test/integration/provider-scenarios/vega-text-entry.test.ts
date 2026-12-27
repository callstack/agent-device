import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { VegaTvRemoteKey } from '@agent-device/contracts/tv-remote';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { VegaToolProvider } from '@agent-device/contracts/vega-tool-provider';
import { AppError, discloseDispatch } from '@agent-device/kernel/errors';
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
<child x="120" y="410" width="760" height="80" id="${FIELD_TOOLKIT_ID}" editable="true" focusable="true" role="edit"><text>FIELD_TEXT</text></child>
</child>
</window>`;
const INITIAL_FIELD_TEXT = 'old';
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
type VegaFault = 'none' | 'focus-never-lands' | 'keyboard-never-opens' | 'vda-lost-before-fill';

/** How the scripted keyboard answers, so a scenario can withhold one part of it. */
type VegaScript = Readonly<{
  fault?: VegaFault;
  /** Whether the keyboard the device shows carries its own Clear key. */
  hasClearKey?: boolean;
  /** Vega OS 2.0: no keyboard dialog opens, and the focused field takes deletes and text itself. */
  opensNoDialog?: boolean;
}>;

/**
 * A Vega TV whose Automation Toolkit answers one form: focusing the field opens the system keyboard, Select
 * opens it when focus alone does not, and Back closes it — as on the device. `script` withholds one of those.
 */
function scriptedVegaTv(script: VegaScript = {}) {
  const fault = script.fault ?? 'none';
  const hasClearKey = script.hasClearKey ?? true;
  const opensNoDialog = script.opensNoDialog ?? false;
  const opensDialog = fault === 'none' && !opensNoDialog;
  const intents: VegaIntent[] = [];
  let fieldText = INITIAL_FIELD_TEXT;
  let isKeyboardOpen = false;
  let isFieldFocused = false;
  const ok = (stdout = '') => ({ stdout, stderr: '', exitCode: 0 });
  const form = () => {
    const withText = FORM.replace('FIELD_TEXT', fieldText);
    return isFieldFocused
      ? withText.replace(` id="${FIELD_TOOLKIT_ID}"`, ` id="${FIELD_TOOLKIT_ID}" focused="true"`)
      : withText;
  };
  // Keys reach the focused field itself on a device with no dialog, and through the keyboard when one is open.
  const keysReachField = () => isFieldFocused && (opensNoDialog || isKeyboardOpen);
  const pageSource = () =>
    `<root><app appName="${APP_ID}">${form()}</app>${
      isKeyboardOpen ? (hasClearKey ? KEYBOARD : KEYBOARD_WITHOUT_CLEAR) : ''
    }</root>`;
  const devicesTakingKeysInPlace = new Set<string>();
  /** The id of a keyboard key, which only exists while its keyboard is on screen. */
  const keyboardKeyObjectId = (params: unknown): number => {
    if (!isKeyboardOpen) return 0;
    const testId = (params as { args?: { test_id?: string } }).args?.test_id;
    if (testId === 'key_Done') return 99;
    return hasClearKey && testId === 'key_Clear' ? 98 : 0;
  };
  let isVdaReachable = true;
  /** As the plugin's device shell does once no `vda` shell reaches the device: it refuses before sending. */
  const refuseWithoutVda = () => {
    if (isVdaReachable) return;
    throw discloseDispatch(
      new AppError('COMMAND_FAILED', `No vda shell reaches the Vega device ${VEGA_TV.id}.`, {
        reason: 'vega-vda-device-not-listed',
        deviceId: VEGA_TV.id,
      }),
      'no',
    );
  };
  const provider: VegaToolProvider = {
    isAvailable: async () => true,
    version: async () => ok(),
    listDevices: async () => ok(),
    checkConnected: async () => ok(),
    launchApp: async () => ok(),
    terminateApp: async () => ok(),
    pressRemote: async (_deviceId, key) => {
      refuseWithoutVda();
      intents.push({ intent: 'pressRemote', key });
      if (key === 'KEY_BACK') isKeyboardOpen = false;
      if (key === 'KEY_ENTER' && opensDialog) isKeyboardOpen = true;
      return ok();
    },
    pressDelete: async (_deviceId, repeat) => {
      refuseWithoutVda();
      intents.push({ intent: 'pressDelete', repeat });
      if (keysReachField()) fieldText = fieldText.slice(0, Math.max(0, fieldText.length - repeat));
      return ok();
    },
    callToolkit: async (_deviceId, request) => {
      refuseWithoutVda();
      const { method, params } = JSON.parse(request) as { method: string; params: unknown };
      if (method === 'getPageSource') {
        return JSON.stringify({ jsonrpc: '2.0', id: 1, result: pageSource() });
      }
      if (method === 'findObject') {
        return JSON.stringify({ jsonrpc: '2.0', id: 1, result: keyboardKeyObjectId(params) });
      }
      if (method === 'getAttributes') {
        const isAskedField = (params as { id?: unknown }).id === FIELD_TOOLKIT_ID;
        return JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: { focused: isAskedField && isFieldFocused },
        });
      }
      intents.push({ intent: 'toolkit', method, params });
      if (method === 'click' && (params as { id?: unknown }).id === 98) fieldText = '';
      if (method === 'setFocus') {
        isFieldFocused = fault !== 'focus-never-lands';
        if (opensDialog) isKeyboardOpen = true;
      }
      return JSON.stringify({ jsonrpc: '2.0', id: 1, result: true });
    },
    sendText: async (_deviceId, text, { holdShift }) => {
      refuseWithoutVda();
      intents.push({ intent: 'sendText', text, holdShift });
      if (keysReachField()) fieldText += text;
      return ok();
    },
    takesKeysInPlace: ({ deviceId, appName }) =>
      devicesTakingKeysInPlace.has(`${deviceId}/${appName}`),
    noteTakesKeysInPlace: ({ deviceId, appName }) => {
      devicesTakingKeysInPlace.add(`${deviceId}/${appName}`);
    },
    touch: async (_deviceId, { x, y }) => {
      refuseWithoutVda();
      intents.push({ intent: 'touch', x, y });
      return ok();
    },
  };
  /** The device leaves `vda` after the snapshot, when the scenario withholds the route from the fill. */
  const beforeFill = () => {
    if (fault === 'vda-lost-before-fill') isVdaReachable = false;
  };
  return { provider, intents, beforeFill };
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
      tv.beforeFill();

      return await daemon.callCommand('fill', [`@${ref}`, 'hi'], SELECTION);
    },
  );
}

test('fill through the daemon clears the field before typing, since send_text appends', async () => {
  const tv = scriptedVegaTv();

  await fillOnVega(tv);

  assert.deepEqual(tv.intents, [
    { intent: 'toolkit', method: 'setFocus', params: { id: FIELD_TOOLKIT_ID } },
    { intent: 'toolkit', method: 'click', params: { id: 98 } },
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

test('on a device with no keyboard dialog, fill clears and types in the focused field itself', async () => {
  const tv = scriptedVegaTv({ opensNoDialog: true });

  assertRpcOk(await fillOnVega(tv));

  assert.deepEqual(tv.intents, [
    { intent: 'toolkit', method: 'setFocus', params: { id: FIELD_TOOLKIT_ID } },
    { intent: 'pressRemote', key: 'KEY_ENTER' },
    { intent: 'pressDelete', repeat: INITIAL_FIELD_TEXT.length },
    { intent: 'sendText', text: 'hi', holdShift: false },
  ]);
});

test('fill refuses when no keyboard opens and the field ignores its keys, and types nothing', async () => {
  const tv = scriptedVegaTv({ fault: 'keyboard-never-opens' });

  assertRpcError(
    await fillOnVega(tv),
    500,
    'COMMAND_FAILED',
    /keyboard did not open for the fill field/,
  );

  assert.deepEqual(
    tv.intents.filter(({ intent }) => intent === 'sendText' || intent === 'touch'),
    [],
    `nothing was typed or touched: ${JSON.stringify(tv.intents)}`,
  );
  assert.ok(
    tv.intents.some(({ intent }) => intent === 'pressRemote'),
    'fill pressed Select before refusing',
  );
});
test('fill refuses, before it focuses, clears or types, once no vda shell reaches the device', async () => {
  const tv = scriptedVegaTv({ fault: 'vda-lost-before-fill' });

  const response = await fillOnVega(tv);

  const error = assertRpcError(response, 500, 'COMMAND_FAILED', /No vda shell reaches/);
  const details = error.details as { dispatched?: unknown; reason?: unknown } | undefined;
  assert.equal(details?.reason, 'vega-vda-device-not-listed');
  assert.equal(details?.dispatched, 'no');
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

  // A press costs ~0.3s on the device, so the burst is capped to keep a fill inside a request
  const repeat = deletes[0]!.repeat;
  assert.ok(
    Number.isInteger(repeat) && repeat > 0 && repeat * 300 < 30_000,
    `${repeat} deletes must fit the 30s device command timeout`,
  );
});
