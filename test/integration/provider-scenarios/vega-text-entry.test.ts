import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { VegaTvRemoteKey } from '@agent-device/contracts/tv-remote';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { VegaToolProvider } from '@agent-device/platform-vega';
import { assertRpcOk } from './assertions.ts';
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

const FORM = `<window x="0" y="0" width="1920" height="1080" id="1">
<child x="100" y="400" width="800" height="100" id="70" focusable="true" test_id="name-field">
<child x="120" y="410" width="760" height="80" id="${FIELD_TOOLKIT_ID}" editable="true" focusable="true" role="edit"/>
</child>
</window>`;
const KEYBOARD = `<app appName="com.example.keyboard"><window x="500" y="200" width="900" height="600">
<child x="1000" y="700" width="400" height="80" id="99" focusable="true" test_id="key_Done"/></window></app>`;

type VegaIntent =
  | { intent: 'toolkit'; method: string; params: unknown }
  | { intent: 'sendText'; text: string; holdShift: boolean }
  | { intent: 'pressRemote'; key: VegaTvRemoteKey }
  | { intent: 'touch'; x: number; y: number };

/**
 * A Vega TV whose Automation Toolkit answers one form; focusing the field opens the system keyboard
 * and Back closes it, as on the device.
 */
function scriptedVegaTv() {
  const intents: VegaIntent[] = [];
  let isKeyboardOpen = false;
  let isFieldFocused = false;
  const ok = (stdout = '') => ({ stdout, stderr: '', exitCode: 0 });
  const form = () =>
    isFieldFocused
      ? FORM.replace(` id="${FIELD_TOOLKIT_ID}"`, ` id="${FIELD_TOOLKIT_ID}" focused="true"`)
      : FORM;
  const pageSource = () =>
    `<root><app appName="${APP_ID}">${form()}</app>${isKeyboardOpen ? KEYBOARD : ''}</root>`;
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
        const result = { focused: isAskedField && isFieldFocused };
        return ok(JSON.stringify({ jsonrpc: '2.0', id: 1, result }));
      }
      intents.push({ intent: 'toolkit', method, params });
      if (method === 'setFocus') {
        isFieldFocused = true;
        isKeyboardOpen = true;
      }
      return ok(JSON.stringify({ jsonrpc: '2.0', id: 1, result: true }));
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

test('fill through the daemon reaches the Vega device', async () => {
  const tv = scriptedVegaTv();

  await withProviderScenarioResource(
    async () =>
      await createProviderScenarioHarness({
        vegaToolProvider: () => tv.provider,
        deviceInventoryProvider: async () => [VEGA_TV],
      }),
    async (daemon) => {
      assertRpcOk(await daemon.callCommand('open', [APP_ID], SELECTION));

      const refOf = async (identifier: string) => {
        const snapshot = assertRpcOk<{ nodes: Array<{ ref: string; identifier?: string }> }>(
          await daemon.callCommand('snapshot', [], { ...SELECTION, snapshotInteractiveOnly: true }),
        );
        return `@${snapshot.nodes.find((node) => node.identifier === identifier)?.ref}`;
      };

      assertRpcOk(await daemon.callCommand('fill', [await refOf('name-field'), 'hi'], SELECTION));
      assertRpcOk(await daemon.callCommand('close', [APP_ID], SELECTION));

      assert.deepEqual(tv.intents, [
        { intent: 'toolkit', method: 'setFocus', params: { id: FIELD_TOOLKIT_ID } },
        { intent: 'sendText', text: 'hi', holdShift: false },
      ]);
    },
  );
});
