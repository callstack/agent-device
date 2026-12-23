import assert from 'node:assert/strict';
import { afterEach, beforeEach, test, vi } from 'vitest';
import { closeVegaKeyboard, fillVegaPoint, tapVegaPoint, typeVegaText } from '../text-input.ts';
import { withVegaToolProvider } from '../tool-provider.ts';
import {
  createVegaToolProviderStub,
  isAgentDeviceError,
  type VegaAdapterStub,
} from '../command-host.fixtures.ts';

const VVD = { id: 'VirtualDevice' };

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

/** Runs `task` against `adapter`, advancing the fake clock through every poll and wait it schedules. */
async function onDevice<T>(adapter: VegaAdapterStub, task: () => Promise<T>): Promise<T> {
  const running = withVegaToolProvider(createVegaToolProviderStub(adapter), task);
  running.catch(() => undefined);
  await vi.runAllTimersAsync();
  return await running;
}

const FORM = `<root><app appName="com.example.app"><window x="0" y="0" width="1920" height="1080" id="1">
<child x="100" y="400" width="800" height="100" id="70" focusable="true" test_id="name-field">
<child x="120" y="410" width="760" height="80" id="7" editable="true" focusable="true" role="edit"/>
</child>
<child x="50" y="650" width="300" height="100" id="9" clickable="true" focusable="true" role="button"/>
</window></app>`;

const CLOSED = `${FORM}</root>`;
const KEYBOARD_OPEN = `${FORM}<app appName="com.example.keyboard"><window x="500" y="200" width="900" height="600">
<child x="1000" y="700" width="400" height="80" id="99" focusable="true" test_id="key_Done"/>
<child x="900" y="800" width="180" height="90" id="98" clickable="true" focusable="true" test_id="key_Clear"/></window></app></root>`;
const KEYBOARD_WITHOUT_CLEAR = `${FORM}<app appName="com.example.keyboard"><window x="500" y="200" width="900" height="600">
<child x="1000" y="700" width="400" height="80" id="99" focusable="true" test_id="key_Done"/></window></app></root>`;

/** The toolkit click on `key_Clear` as it is placed in KEYBOARD_OPEN. */
const CLEAR_KEY_CLICK = '{"jsonrpc":"2.0","id":1,"method":"click","params":{"id":98}}';
const DELETE_BURST =
  /^for i in \$\(seq 1 \d+\); do inputd-cli button_press KEY_DELETE --holdDuration 40 & sleep 0.08; done; wait$/;

const answer = (result: unknown) => ({
  stdout: JSON.stringify({ id: 1, jsonrpc: '2.0', result }),
  stderr: '',
  exitCode: 0,
});

/**
 * A device whose page source is the next of `screens` on each read (the last repeats), or what
 * `screenFor` answers from the actions so far; its toolkit answers `setFocus` and `click` with true,
 * and it records every command run on it.
 */
function scriptedDevice(
  screens: readonly string[] = [CLOSED],
  screenFor?: (actionsSoFar: readonly string[]) => string,
) {
  const deviceCommands: string[] = [];
  let read = 0;
  // A field drawn empty in the screen shows what the actions so far typed into it: the Clear key and a delete
  // burst empty it, and send_text appends.
  const typedText = () => {
    let value = '';
    for (const action of actions()) {
      if (action === CLEAR_KEY_CLICK || DELETE_BURST.test(action)) value = '';
      value += /send_text '([^']*)'/.exec(action)?.[1] ?? '';
    }
    return value;
  };
  const currentScreen = () =>
    (screenFor?.(actions()) ?? screens[Math.min(read, screens.length - 1)]!).replace(
      'role="edit"/>',
      `role="edit"><text>${typedText()}</text></child>`,
    );
  let focusedId: string | undefined;
  const withFocus = (xml: string) =>
    focusedId === undefined
      ? xml
      : xml.replace(` id="${focusedId}"`, ` id="${focusedId}" focused="true"`);
  const adapter: VegaAdapterStub = {
    isAvailable: async () => true,
    run: async () => {
      throw new Error('text input runs on the device shell, not the Vega CLI');
    },
    runOnDevice: async (_deviceId, command) => {
      deviceCommands.push(command);
      if (command.includes('getPageSource')) {
        const xml = withFocus(currentScreen());
        read += 1;
        return answer(xml);
      }
      if (command.includes('"method":"findObject"')) {
        const askedTestId = /"test_id":"([^"]+)"/.exec(command)?.[1];
        const node = new RegExp(`id="(\\d+)"[^>]*test_id="${askedTestId}"`).exec(currentScreen());
        return answer(node ? Number(node[1]) : 0);
      }
      if (command.includes('"method":"getAttributes"')) {
        const askedId = /"params":\{"id":(\d+)/.exec(command)?.[1];
        return answer({ focused: askedId !== undefined && askedId === focusedId });
      }
      if (/"method":"(setFocus|click)"/.test(command)) {
        if (command.includes('"method":"setFocus"')) {
          focusedId = /"params":\{"id":(\d+)\}/.exec(command)?.[1];
        }
        return answer(true);
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    },
  };
  const actions = () =>
    deviceCommands.filter(
      (command) =>
        !command.includes('getPageSource') &&
        !command.includes('"method":"findObject"') &&
        !command.includes('"method":"getAttributes"'),
    );
  return { adapter, actions, deviceCommands };
}

test.each([
  [
    'lower case, digits and symbols as one run',
    'ab.c-1_x',
    0,
    ["inputd-cli send_text 'ab.c-1_x' --interval 20"],
  ],
  [
    'capitals with Shift held between the runs around them',
    'ab1RTy',
    0,
    [
      "inputd-cli send_text 'ab1' --interval 20",
      "inputd-cli send_text 'RT' --holdShift --interval 20",
      "inputd-cli send_text 'y' --interval 20",
    ],
  ],
  ['a key delay as the interval', 'ab', 40, ["inputd-cli send_text 'ab' --interval 40"]],
  [
    'a quote kept inside the shell argument',
    "a'b",
    0,
    [String.raw`inputd-cli send_text 'a'\''b' --interval 20`],
  ],
])('send_text shapes %s', async (_name, text, delayMs, expected) => {
  const { adapter, actions } = scriptedDevice();

  await onDevice(adapter, () => typeVegaText(VVD, text, delayMs));

  assert.deepEqual(actions(), expected);
});

test('fill clears the field it focuses, since send_text appends to what is there', async () => {
  const { adapter, actions } = scriptedDevice([CLOSED, KEYBOARD_OPEN]);

  await onDevice(adapter, () => fillVegaPoint(VVD, { x: 400.4, y: 450.6 }, 'hi', 0));

  const [focus, ...rest] = actions();
  assert.match(focus!, /"method":"setFocus","params":\{"id":7\}/);
  assert.deepEqual(rest, [CLEAR_KEY_CLICK, "inputd-cli send_text 'hi' --interval 20"]);
});

test('fill with no text is the clear primitive: it clears and types nothing', async () => {
  const { adapter, actions } = scriptedDevice([CLOSED, KEYBOARD_OPEN]);

  await onDevice(adapter, () => fillVegaPoint(VVD, { x: 400, y: 450 }, '', 0));

  const [focus, ...rest] = actions();
  assert.match(focus!, /"method":"setFocus","params":\{"id":7\}/);
  assert.deepEqual(rest, [CLEAR_KEY_CLICK]);
});

test('fill falls back to one delete burst for a keyboard with no Clear key', async () => {
  const { adapter, actions } = scriptedDevice([CLOSED, KEYBOARD_WITHOUT_CLEAR]);

  await onDevice(adapter, () => fillVegaPoint(VVD, { x: 400, y: 450 }, 'hi', 0));

  assert.equal(
    actions().filter((action) => DELETE_BURST.test(action)).length,
    1,
    `the whole burst is one device command: ${JSON.stringify(actions())}`,
  );
  assert.ok(
    !actions().some((action) => action.startsWith('inputd-cli touch')),
    'no Clear key was touched',
  );
  assert.equal(actions().at(-1), "inputd-cli send_text 'hi' --interval 20");
});

test('fill waits for a field at the point, so a read still showing the previous screen focuses no button there', async () => {
  const previousScreen = `<root><app appName="com.example.app"><window x="0" y="0" width="1920" height="1080" id="1">
<child x="100" y="400" width="800" height="100" id="5" clickable="true" focusable="true" role="button"/>
</window></app></root>`;
  const { adapter, actions } = scriptedDevice([previousScreen, CLOSED, KEYBOARD_OPEN]);

  await onDevice(adapter, () => fillVegaPoint(VVD, { x: 400, y: 450 }, 'hi', 0));

  assert.match(actions()[0]!, /"method":"setFocus","params":\{"id":7\}/);
});

const OTHER_FIELD_SCREEN = `<root><app appName="com.example.app"><window x="0" y="0" width="1920" height="1080" id="1">
<child x="100" y="400" width="800" height="100" id="6" editable="true" focusable="true" role="edit" test_id="other-field"/>
</window></app></root>`;

test('fill with a resolved field waits until that field is at the point, matching the id its wrapper carries', async () => {
  const { adapter, actions } = scriptedDevice([OTHER_FIELD_SCREEN, CLOSED, KEYBOARD_OPEN]);

  await onDevice(adapter, () =>
    fillVegaPoint(VVD, { x: 400, y: 450 }, 'hi', 0, { identifier: 'name-field' }),
  );

  assert.match(actions()[0]!, /"method":"setFocus","params":\{"id":7\}/);
  assert.deepEqual(actions().slice(1), [
    CLEAR_KEY_CLICK,
    "inputd-cli send_text 'hi' --interval 20",
  ]);
});

test('fill refuses, typing nothing, when a different field stays at the point', async () => {
  const { adapter, actions } = scriptedDevice([OTHER_FIELD_SCREEN]);

  await assert.rejects(
    onDevice(adapter, () =>
      fillVegaPoint(VVD, { x: 400, y: 450 }, 'hi', 0, { identifier: 'name-field' }),
    ),
    (error: unknown) =>
      isAgentDeviceError(error) &&
      error.details?.reason === 'vega_fill_target_moved' &&
      error.details?.foundIdentifier === 'other-field' &&
      error.details?.dispatched === 'no',
  );

  assert.deepEqual(actions(), []);
});

test('fill opens the keyboard with Select when focus does not open it', async () => {
  const { adapter, actions } = scriptedDevice([], (actionsSoFar) =>
    actionsSoFar.some((action) => action.includes('KEY_ENTER')) ? KEYBOARD_OPEN : CLOSED,
  );

  await onDevice(adapter, () => fillVegaPoint(VVD, { x: 400, y: 450 }, 'hi', 0));

  assert.deepEqual(actions().slice(1), [
    'inputd-cli button_press KEY_ENTER --holdDuration 40',
    CLEAR_KEY_CLICK,
    "inputd-cli send_text 'hi' --interval 20",
  ]);
});

/**
 * The form with no keyboard dialog, its field holding `text`, or its placeholder when `text` is empty. As on
 * Vega OS 2.0, a field that showed a placeholder keeps `showingHintText` once text is typed; its caret moves.
 */
const inPlaceForm = (text: string) =>
  CLOSED.replace(
    'role="edit"/>',
    `role="edit"><text>${text || 'Type here'}</text><traits><editable showingHintText="true" selectionStart="${text.length}" selectionEnd="${text.length}"/></traits></child>`,
  );

test('with no keyboard dialog, fill deletes again when the tree showed a truncated value', async () => {
  const { adapter, actions } = scriptedDevice([], (actionsSoFar) => {
    const bursts = actionsSoFar.filter((action) => DELETE_BURST.test(action)).length;
    if (actionsSoFar.some((action) => action.includes('send_text'))) return inPlaceForm('hi');
    return inPlaceForm(['long valu', 'e', ''][bursts]!);
  });

  await onDevice(adapter, () => fillVegaPoint(VVD, { x: 400, y: 450 }, 'hi', 0));

  assert.deepEqual(actions().slice(1), [
    'inputd-cli button_press KEY_ENTER --holdDuration 40',
    'for i in $(seq 1 9); do inputd-cli button_press KEY_DELETE --holdDuration 40 & sleep 0.08; done; wait',
    'for i in $(seq 1 64); do inputd-cli button_press KEY_DELETE --holdDuration 40 & sleep 0.08; done; wait',
    "inputd-cli send_text 'hi' --interval 20",
  ]);
});

test('with no keyboard dialog, fill waits for the tree to show the typed text', async () => {
  let readsAfterTyping = 0;
  const { adapter, actions } = scriptedDevice([], (actionsSoFar) => {
    if (!actionsSoFar.some((action) => action.includes('send_text'))) return inPlaceForm('');
    readsAfterTyping += 1;
    return inPlaceForm(readsAfterTyping > 3 ? 'hi' : '');
  });

  await onDevice(adapter, () => fillVegaPoint(VVD, { x: 400, y: 450 }, 'hi', 0));

  assert.equal(actions().at(-1), "inputd-cli send_text 'hi' --interval 20");
});

test('with no keyboard dialog, fill clears text typed into a field that showed a placeholder', async () => {
  const { adapter, actions } = scriptedDevice([], (actionsSoFar) => {
    if (actionsSoFar.some((action) => action.includes('send_text'))) return inPlaceForm('hi');
    return inPlaceForm(actionsSoFar.some((action) => DELETE_BURST.test(action)) ? '' : 'abc');
  });

  await onDevice(adapter, () => fillVegaPoint(VVD, { x: 400, y: 450 }, 'hi', 0));

  assert.deepEqual(actions().slice(2), [
    'for i in $(seq 1 3); do inputd-cli button_press KEY_DELETE --holdDuration 40 & sleep 0.08; done; wait',
    "inputd-cli send_text 'hi' --interval 20",
  ]);
});

test('once a device took a fill in place, the next fill there skips the wait for a keyboard dialog', async () => {
  const { adapter, actions } = scriptedDevice([], (actionsSoFar) => {
    let value = '';
    for (const action of actionsSoFar) {
      if (DELETE_BURST.test(action)) value = '';
      value += /send_text '([^']*)'/.exec(action)?.[1] ?? '';
    }
    return inPlaceForm(value);
  });
  const provider = createVegaToolProviderStub(adapter);
  const fillTwice = withVegaToolProvider(provider, async () => {
    await fillVegaPoint(VVD, { x: 400, y: 450 }, 'one', 0);
    await fillVegaPoint(VVD, { x: 400, y: 450 }, 'two', 0);
  });
  fillTwice.catch(() => undefined);
  await vi.runAllTimersAsync();
  await fillTwice;

  const selects = actions().filter((action) => action.includes('KEY_ENTER'));
  assert.equal(
    selects.length,
    1,
    `only the first fill pressed Select: ${JSON.stringify(actions())}`,
  );
  assert.equal(actions().at(-1), "inputd-cli send_text 'two' --interval 20");
});

test('a refill on a proven device waits for a lagging tree instead of clearing the field again', async () => {
  let readsAfterSecondText = 0;
  const { adapter, actions } = scriptedDevice([], (actionsSoFar) => {
    const typed = actionsSoFar.filter((action) => action.includes('send_text'));
    if (typed.length < 2) return inPlaceForm(typed.length === 1 ? 'one' : '');
    readsAfterSecondText += 1;
    return inPlaceForm(readsAfterSecondText > 6 ? 'two words' : 'two w');
  });
  const provider = createVegaToolProviderStub(adapter);
  const fillTwice = withVegaToolProvider(provider, async () => {
    await fillVegaPoint(VVD, { x: 400, y: 450 }, 'one', 0);
    await fillVegaPoint(VVD, { x: 400, y: 450 }, 'two words', 0);
  });
  fillTwice.catch(() => undefined);
  await vi.runAllTimersAsync();
  await fillTwice;

  assert.ok(
    !actions().some((action) => action.includes('seq 1 64')),
    `no full clear for a tree that was still catching up: ${JSON.stringify(actions())}`,
  );
});

test('with no keyboard dialog, fill reports text that never reached an empty field', async () => {
  const { adapter } = scriptedDevice([inPlaceForm('')]);

  await assert.rejects(
    onDevice(adapter, () => fillVegaPoint(VVD, { x: 400, y: 450 }, 'hi', 0)),
    /did not take the typed text/,
  );
});

test('fill first closes a keyboard left open, so the text reaches the field under the point', async () => {
  const { adapter, actions } = scriptedDevice([], (actionsSoFar) => {
    if (actionsSoFar.some((action) => action.includes('"method":"setFocus"'))) return KEYBOARD_OPEN;
    return actionsSoFar.some((action) => action.includes('KEY_BACK')) ? CLOSED : KEYBOARD_OPEN;
  });

  await onDevice(adapter, () => fillVegaPoint(VVD, { x: 400, y: 450 }, 'hi', 0));

  assert.equal(actions()[0], 'inputd-cli button_press KEY_BACK --holdDuration 40');
  assert.match(actions()[1]!, /"method":"setFocus"/);
  assert.deepEqual(actions().slice(2), [
    CLEAR_KEY_CLICK,
    "inputd-cli send_text 'hi' --interval 20",
  ]);
});

test('closing the keyboard presses Back only while it is open, and says whether it did', async () => {
  const closed = scriptedDevice([CLOSED]);
  await onDevice(closed.adapter, async () =>
    assert.equal(await closeVegaKeyboard(VVD), false, 'nothing was open to close'),
  );
  assert.deepEqual(closed.actions(), []);

  const open = scriptedDevice([], (actionsSoFar) =>
    actionsSoFar.some((action) => action.includes('KEY_BACK')) ? CLOSED : KEYBOARD_OPEN,
  );
  await onDevice(open.adapter, async () =>
    assert.equal(await closeVegaKeyboard(VVD), true, 'an open keyboard was closed'),
  );
  assert.deepEqual(open.actions(), ['inputd-cli button_press KEY_BACK --holdDuration 40']);
});

test('a tap activates the element under the point through the toolkit, without a touch', async () => {
  const { adapter, actions } = scriptedDevice();

  await onDevice(adapter, () => tapVegaPoint(VVD, { x: 100, y: 740 }));

  assert.equal(actions().length, 1);
  assert.match(actions()[0]!, /"method":"click","params":\{"id":9\}/);
});

test('a tap on no element is one touch at the rounded point', async () => {
  const { adapter, actions } = scriptedDevice();

  await onDevice(adapter, () => tapVegaPoint(VVD, { x: 1500.2, y: 1000.7 }));

  assert.deepEqual(actions(), ['inputd-cli touch 1500 1001']);
});

test('a failing device command is reported, not swallowed', async () => {
  const adapter: VegaAdapterStub = {
    isAvailable: async () => true,
    run: async () => ({ stdout: '', stderr: 'no device', exitCode: 1 }),
    runOnDevice: async () => ({ stdout: '', stderr: 'no device', exitCode: 1 }),
  };

  await assert.rejects(
    onDevice(adapter, () => typeVegaText(VVD, 'a', 0)),
    /Failed to type text/,
  );
});

test.each([
  ['fill', () => fillVegaPoint(VVD, { x: 400, y: 450 }, 'Zażółć', 0)],
  ['type', () => typeVegaText(VVD, 'hi 東京', 0)],
])('%s refuses non-ASCII text before touching the device', async (_name, run) => {
  const { adapter, deviceCommands } = scriptedDevice();

  await assert.rejects(onDevice(adapter, run), (error: unknown) => {
    assert.ok(isAgentDeviceError(error));
    assert.equal(error.details?.reason, 'vega_text_unsupported');
    assert.equal(error.details?.dispatched, 'no');
    return true;
  });
  assert.deepEqual(deviceCommands, []);
});
