import type {
  VegaCommandOptions,
  VegaCommandResult,
} from '@agent-device/contracts/vega-tool-provider';
import { pollUntilSettled } from './poll.ts';
import type { ElementTextTarget } from '@agent-device/contracts/element-text-runtime';
import {
  AppError,
  createRequestCanceledError,
  discloseDispatch,
  requireCommandSuccess,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import type { XmlNode } from '@agent-device/xml';
import {
  callVegaToolkit,
  VEGA_DEVICE_COMMAND_TIMEOUT_MS,
  type VegaDevice,
} from './automation-toolkit.ts';
import { pressVegaTvRemote } from './input-actions.ts';
import { parseVegaPageSource, readVegaPageSource } from './snapshot.ts';
import { resolveVegaToolProvider } from './tool-provider.ts';

/** inputd types at 100 ms a character by default; 20 ms still lands every character on hardware. */
const FAST_TYPING_INTERVAL_MS = 20;

/** The keyboard opens a moment after a field takes focus; text sent before then is dropped. */
const KEYBOARD_OPENS_ITSELF_MS = 1_200;
const KEYBOARD_OPENS_ON_SELECT_MS = 1_500;
const KEYBOARD_CLOSES_MS = 3_000;
const KEYBOARD_REDRAW_MS = 600;
const FIELD_REAPPEARS_MS = 3_000;
/** A field that takes keys at all shows the first deletes within this; one that ignores them is refused after it. */
const FIELD_RESPONDS_MS = 1_500;
/** On hardware the tree can take a few seconds to show the whole typed text, so a final check waits that long. */
const FIELD_TEXT_CATCHES_UP_MS = 4_000;
const POLL_MS = 120;

/**
 * Keys only the system keyboard dialog shows: the dialog is open while the toolkit can find one. A single-line
 * field's layout ends in Done, a multiline field's in Next, and both carry Clear.
 */
const KEYBOARD_KEY_TEST_IDS = ['key_Done', 'key_Next', 'key_Clear'] as const;

const KEYBOARD_CLEAR_KEY_TEST_ID = 'key_Clear';

// A delete on an empty field does nothing, so over-sending is safe; at about 0.3 s a press this bounds a fill near 19 s.
const MAX_CLEAR_PRESSURES = 64;

type TextRun = { text: string; isUpperCase: boolean };
type Point = Readonly<{ x: number; y: number }>;

function splitByCase(text: string): TextRun[] {
  const runs: TextRun[] = [];
  for (const character of text) {
    const isUpperCase = character !== character.toLowerCase();
    const last = runs.at(-1);
    if (last?.isUpperCase === isUpperCase) {
      last.text += character;
    } else {
      runs.push({ text: character, isUpperCase });
    }
  }
  return runs;
}

/** `send_text` exits 0 on a run holding a non-ASCII character and types none of it, so such text is refused unsent. */
function requireTypeableText(device: VegaDevice, text: string): void {
  if (/^\p{ASCII}*$/u.test(text)) return;
  throw discloseDispatch(
    new AppError('COMMAND_FAILED', 'The Vega text command types ASCII characters only', {
      reason: VEGA_TEXT_INPUT_REASONS.textUnsupported.reason,
      deviceId: device.id,
      hint: 'Nothing was typed. Use text without accented letters, other scripts, or emoji, or tap the keys of the on-screen keyboard where it has them.',
    }),
    'no',
  );
}

/** Types into the focused field; `send_text` types lower case unless Shift is held, so capitals go as their own run. */
export async function typeVegaText(
  device: VegaDevice,
  text: string,
  delayMs: number,
  signal?: AbortSignal,
): Promise<void> {
  requireTypeableText(device, text);
  const provider = resolveVegaToolProvider();
  const intervalMs = delayMs > 0 ? Math.round(delayMs) : FAST_TYPING_INTERVAL_MS;
  for (const { text: run, isUpperCase } of splitByCase(text)) {
    if (signal?.aborted) throw createRequestCanceledError();
    requireDeviceSuccess(
      await provider.sendText(
        device.id,
        run,
        { holdShift: isUpperCase, intervalMs },
        deviceCommandOptions(signal, [...run].length * intervalMs),
      ),
      device,
      'Failed to type text on the Vega device',
    );
  }
}

/**
 * `fill` with empty text is the clear primitive, so the clear runs even then. A device no `vda` shell reaches
 * refuses at the first device command, before the keyboard, focus or clear touch the field.
 */
export async function fillVegaPoint(
  device: VegaDevice,
  point: Point,
  text: string,
  delayMs: number,
  target?: ElementTextTarget,
  signal?: AbortSignal,
): Promise<void> {
  requireTypeableText(device, text);
  if (await isKeyboardOpen(device, signal)) await closeOpenKeyboard(device, signal);
  const field = await waitForFieldAt(device, point, target?.identifier, signal);
  const provider = resolveVegaToolProvider();
  // Whether a keyboard opens is the app's choice, so what a fill learned holds for this app on this device.
  const surface = field.appName ? { deviceId: device.id, appName: field.appName } : undefined;
  const takesKeysInPlace = surface !== undefined && provider.takesKeysInPlace(surface);
  await callVegaToolkit(device, 'setFocus', { id: field.id }, signal);
  await waitForFocus(device, field.id, signal);
  if (takesKeysInPlace) {
    await refillProvenField(device, point, field, text, delayMs, signal);
    return;
  }
  if (await openKeyboard(device, signal)) {
    await clearFocusedField(device, signal);
    if (text.length > 0) await typeVegaText(device, text, delayMs, signal);
    await requireFieldShows(device, point, field, text, signal);
    return;
  }
  await fillFieldInPlace(device, point, field, text, delayMs, signal);
  if (surface) provider.noteTakesKeysInPlace(surface);
}

/**
 * On a device whose fields already took a fill in place, the deletes and the text go out back to back and the
 * field is read once at the end. A value the tree had truncated leaves text behind, so it is cleared in full and
 * typed again once.
 */
async function refillProvenField(
  device: VegaDevice,
  point: Point,
  field: ElementAtPoint,
  text: string,
  delayMs: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  const before = fieldText(field.element);
  if (!isSecureField(field.element) && before === text) return;
  // Only the old text after the prefix it shares with the new text is deleted and typed again. At least the
  // last character is retyped: deletes do not fire the app's onChangeText, typed text does, so a fill made of
  // deletes alone would leave the app holding the old value.
  const kept = isSecureField(field.element)
    ? 0
    : Math.min(sharedPrefixLength(before, text), Math.max(text.length - 1, 0));
  const shows = fieldShows(field, text);
  // Text left in front of the typed text; a value the tree has not caught up with yet is waited for instead.
  const keptOldText = (value: string) =>
    !isSecureField(field.element) && value.length > text.length && value.endsWith(text);
  if (before.length > kept) await pressVegaDeleteBurst(device, before.length - kept, signal);
  if (text.length > kept) await typeVegaText(device, text.slice(kept), delayMs, signal);
  const settled = await waitForFieldText(
    device,
    point,
    (value) => shows(value) || keptOldText(value),
    signal,
  );
  if (shows(settled)) return;
  if (!keptOldText(settled)) throw fillNotShownError(device, field);
  // The settled reading is the field's whole value, so exactly that many deletes clear it.
  await pressVegaDeleteBurst(device, settled.length, signal);
  if (text.length > 0) await typeVegaText(device, text, delayMs, signal);
  if (!shows(await waitForFieldText(device, point, shows, signal))) {
    throw fillNotShownError(device, field);
  }
}

async function openKeyboard(device: VegaDevice, signal: AbortSignal | undefined): Promise<boolean> {
  if (await waitForKeyboard(device, true, KEYBOARD_OPENS_ITSELF_MS, signal)) return true;
  await pressVegaTvRemote(device, 'select', undefined, signal);
  return await waitForKeyboard(device, true, KEYBOARD_OPENS_ON_SELECT_MS, signal);
}

/**
 * When the app opens no keyboard dialog, the focused field takes `KEY_DELETE` and `send_text` itself. The field is
 * read back after each step, because a device whose dialog failed to open would drop the keys silently.
 */
async function fillFieldInPlace(
  device: VegaDevice,
  point: Point,
  field: ElementAtPoint,
  text: string,
  delayMs: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  const elementId = field.id;
  const before = fieldText(field.element);
  if (before.length > 0) {
    await pressVegaDeleteBurst(device, before.length, signal);
    let after = await waitForFieldText(
      device,
      point,
      (value) => value.length === 0,
      signal,
      FIELD_RESPONDS_MS,
    );
    if (after === before) {
      throw new AppError('COMMAND_FAILED', 'The Vega keyboard did not open for the fill field', {
        deviceId: device.id,
        elementId,
        hint: 'Nothing was typed. Fill the field again once its screen has settled.',
      });
    }
    // The tree truncates a long value, so a burst sized from it can leave text behind
    if (after.length > 0) {
      await pressVegaDeleteBurst(device, MAX_CLEAR_PRESSURES, signal);
      after = await waitForFieldText(device, point, (value) => value.length === 0, signal);
    }
    if (after.length > 0) {
      throw new AppError('COMMAND_FAILED', 'The Vega fill field did not clear', {
        deviceId: device.id,
        elementId,
      });
    }
  }
  if (text.length === 0) return;
  await typeVegaText(device, text, delayMs, signal);
  // Waiting for the whole text keeps the next fill from reading a value the app is still typing.
  const typed = await waitForFieldText(device, point, fieldShows(field, text), signal);
  if (typed.length === 0) {
    throw new AppError('COMMAND_FAILED', 'The Vega fill field did not take the typed text', {
      deviceId: device.id,
      elementId,
      hint: 'No keyboard dialog opened and the field stayed empty. Fill the field again once its screen has settled.',
    });
  }
  if (!readingShows(field, text, typed)) throw fillNotShownError(device, field);
}

/** Whether a reading of the field is `text`; a secure field shows only as many bullets. */
function fieldShows(field: ElementAtPoint, text: string): (value: string) => boolean {
  return (value) => (isSecureField(field.element) ? value.length === text.length : value === text);
}

function fillNotShownError(device: VegaDevice, field: ElementAtPoint): AppError {
  return new AppError('COMMAND_FAILED', 'The Vega fill field does not show the filled text', {
    deviceId: device.id,
    elementId: field.id,
    hint: 'Take a fresh snapshot and fill the field again.',
  });
}

/** Fails when the field does not come to show `text`. */
async function requireFieldShows(
  device: VegaDevice,
  point: Point,
  field: ElementAtPoint,
  text: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  const value = await waitForFieldText(device, point, fieldShows(field, text), signal);
  if (!readingShows(field, text, value)) throw fillNotShownError(device, field);
}

/**
 * Whether a settled reading shows `text`. The tree reports only the part of a long value that fits the field's
 * width, which no fixed length bounds, so a reading that is the start of the text also counts.
 */
function readingShows(field: ElementAtPoint, text: string, value: string): boolean {
  if (fieldShows(field, text)(value)) return true;
  return value.length > 0 && text.startsWith(value) && !isSecureField(field.element);
}

/**
 * The field's text once `settled` accepts it, or its last reading when the tree never shows that. A field that
 * left the point refuses: an empty reading must not stand in for it.
 */
async function waitForFieldText(
  device: VegaDevice,
  point: Point,
  settled: (text: string) => boolean,
  signal: AbortSignal | undefined,
  timeoutMs = FIELD_TEXT_CATCHES_UP_MS,
): Promise<string> {
  const { value } = await pollUntilSettled<string | undefined>({
    probe: async () => {
      const field = await fieldAtPoint(device, point, signal);
      return field ? fieldText(field.element) : undefined;
    },
    settled: (text) => text !== undefined && settled(text),
    timeoutMs,
    intervalMs: POLL_MS,
    ...(signal ? { signal } : {}),
  });
  if (value === undefined) {
    throw new AppError('COMMAND_FAILED', 'The Vega fill field left the fill point', {
      deviceId: device.id,
      point,
      hint: 'Take a fresh snapshot and fill the field it reports.',
    });
  }
  return value;
}

/** The editable element at the point in a fresh read of the tree. */
async function fieldAtPoint(
  device: VegaDevice,
  point: Point,
  signal: AbortSignal | undefined,
): Promise<ElementAtPoint | undefined> {
  return actionableElementAt(parseVegaPageSource(await readVegaPageSource(device, signal)), point, {
    fieldsOnly: true,
  });
}

function sharedPrefixLength(a: string, b: string): number {
  let length = 0;
  while (length < a.length && length < b.length && a[length] === b[length]) length += 1;
  return length;
}

function editableTraits(field: XmlNode): XmlNode | undefined {
  return field.children
    .find((child) => child.name === 'traits')
    ?.children.find((child) => child.name === 'editable');
}

/** Vega marks a secure field `hidden`, keeping its `inputType` as text. */
function isSecureField(field: XmlNode): boolean {
  const editable = editableTraits(field)?.attributes;
  return editable?.hidden === 'true' || editable?.inputType === 'password';
}

function fieldText(field: XmlNode): string {
  const editable = editableTraits(field);
  // Vega OS 2.0 keeps showingHintText true after text is typed into a field that showed a placeholder;
  // only a placeholder leaves the caret at 0
  if (
    editable?.attributes.showingHintText === 'true' &&
    Number(editable.attributes.selectionEnd ?? 0) === 0
  ) {
    return '';
  }
  return field.children.find((child) => child.name === 'text')?.text ?? '';
}

/** The keyboard's own Clear key, clicked through the toolkit; a keyboard without one is cleared by deleting. */
async function clearFocusedField(
  device: VegaDevice,
  signal: AbortSignal | undefined,
): Promise<void> {
  const clearKeyId = await callVegaToolkit(
    device,
    'findObject',
    { selectorStrategy: 'UiSelector', args: { test_id: KEYBOARD_CLEAR_KEY_TEST_ID } },
    signal,
  );
  if (
    typeof clearKeyId === 'number' &&
    clearKeyId !== 0 &&
    (await callVegaToolkit(device, 'click', { id: clearKeyId }, signal)) === true
  ) {
    return;
  }
  // The field's length cannot be read: the tree shows an empty field as its placeholder and truncates a long value.
  await pressVegaDeleteBurst(device, MAX_CLEAR_PRESSURES, signal);
}

/** The device rejects a repeat count on the key, so the burst is one shell loop: a command per press would spend it on round trips. */
async function pressVegaDeleteBurst(
  device: VegaDevice,
  pressures: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (signal?.aborted) throw createRequestCanceledError();
  const presses = Math.min(pressures, MAX_CLEAR_PRESSURES);
  // Each press is budgeted 0.3 s: its 80 ms stagger and an inputd-cli start of up to ~200 ms.
  requireDeviceSuccess(
    await resolveVegaToolProvider().pressDelete(
      device.id,
      presses,
      deviceCommandOptions(signal, presses * 300),
    ),
    device,
    'Failed to delete the Vega fill field text',
  );
}

/** Clicks the element under the point; a point on no element is touched. */
export async function tapVegaPoint(
  device: VegaDevice,
  point: Point,
  signal?: AbortSignal,
): Promise<void> {
  const root = parseVegaPageSource(await readVegaPageSource(device, signal));
  const elementId = actionableElementAt(root, point)?.id;
  if (
    elementId !== undefined &&
    (await callVegaToolkit(device, 'click', { id: elementId }, signal)) === true
  ) {
    return;
  }
  requireDeviceSuccess(
    await resolveVegaToolProvider().touch(
      device.id,
      { x: Math.round(point.x), y: Math.round(point.y) },
      deviceCommandOptions(signal),
    ),
    device,
    'Failed to tap the Vega device',
  );
}

/**
 * Right after typing, the tree can briefly miss the keyboard while it redraws, so a missing one is looked for again.
 * Answers whether a keyboard was open and has closed.
 */
export async function closeVegaKeyboard(
  device: VegaDevice,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!(await waitForKeyboard(device, true, KEYBOARD_REDRAW_MS, signal))) return false;
  await closeOpenKeyboard(device, signal);
  return true;
}

/** Back closes the keyboard dialog keeping its text, but leaves the app when none is open, so it is pressed only while one is. */
async function closeOpenKeyboard(
  device: VegaDevice,
  signal: AbortSignal | undefined,
): Promise<void> {
  await pressVegaTvRemote(device, 'back', undefined, signal);
  if (!(await waitForKeyboard(device, false, KEYBOARD_CLOSES_MS, signal))) {
    throw new AppError('COMMAND_FAILED', 'The Vega keyboard stayed open after Back', {
      deviceId: device.id,
      hint: 'Run keyboard dismiss again once the keyboard has finished opening.',
    });
  }
}

/** `typingMs` is how long the device itself spends typing: the command waits that on top of its own allowance. */
function deviceCommandOptions(signal: AbortSignal | undefined, typingMs = 0): VegaCommandOptions {
  return {
    allowFailure: true,
    timeoutMs: VEGA_DEVICE_COMMAND_TIMEOUT_MS + typingMs,
    ...(signal ? { signal } : {}),
  };
}

function requireDeviceSuccess(
  result: VegaCommandResult,
  device: VegaDevice,
  failure: string,
): void {
  requireCommandSuccess(result, failure, { deviceId: device.id });
}

/** Asks for the keyboard's own key rather than reading the whole page source. */
async function isKeyboardOpen(
  device: VegaDevice,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const ids = await Promise.all(
    KEYBOARD_KEY_TEST_IDS.map(
      async (testId) =>
        await callVegaToolkit(
          device,
          'findObject',
          { selectorStrategy: 'UiSelector', args: { test_id: testId } },
          signal,
        ),
    ),
  );
  return ids.some((id) => typeof id === 'number' && id !== 0);
}

async function waitForKeyboard(
  device: VegaDevice,
  isOpen: boolean,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const { settled } = await pollUntilSettled({
    probe: async () => await isKeyboardOpen(device, signal),
    settled: (isOpenNow) => isOpenNow === isOpen,
    timeoutMs: timeoutMs,
    intervalMs: POLL_MS,
    ...(signal ? { signal } : {}),
  });
  return settled;
}

/** Why text is refused before any of it is typed. */
const VEGA_TEXT_INPUT_REASONS = {
  // The text has a non-ASCII character, which the device's text command cannot type, so nothing was typed.
  textUnsupported: { reason: 'vega_text_unsupported', commands: ['fill', 'type'] },
} as const satisfies ReasonTable<'Vega text input'>;

/** Why a fill refuses before typing anything. */
const VEGA_FILL_REASONS = {
  // The field at the fill point is not the one the selector resolved.
  fillTargetMoved: { reason: 'vega_fill_target_moved', commands: ['fill'] },
} as const satisfies ReasonTable<'fill'>;

/**
 * The field at the point, once the tree shows one; with a resolved `identifier`, once it shows that field, since a
 * tree still showing the previous screen can hold another field there.
 */
async function waitForFieldAt(
  device: VegaDevice,
  point: Point,
  identifier: string | undefined,
  signal: AbortSignal | undefined,
): Promise<ElementAtPoint> {
  const { value: field } = await pollUntilSettled({
    probe: async () => await fieldAtPoint(device, point, signal),
    settled: (found) =>
      found !== undefined && (identifier === undefined || found.identifier === identifier),
    timeoutMs: FIELD_REAPPEARS_MS,
    intervalMs: POLL_MS,
    ...(signal ? { signal } : {}),
  });
  if (field === undefined) {
    throw new AppError(
      'COMMAND_FAILED',
      'No focusable field at the fill point on the Vega device',
      {
        deviceId: device.id,
        point,
        hint: 'Take a fresh snapshot and fill the field it reports.',
      },
    );
  }
  if (identifier !== undefined && field.identifier !== identifier) {
    throw discloseDispatch(
      new AppError(
        'COMMAND_FAILED',
        `The visible editable at (${point.x}, ${point.y}) is not ${identifier}, so nothing was typed`,
        {
          reason: VEGA_FILL_REASONS.fillTargetMoved.reason,
          deviceId: device.id,
          identifier,
          point,
          ...(field.identifier === undefined ? {} : { foundIdentifier: field.identifier }),
          hint: 'Nothing was typed. Retry the fill with a selector so it resolves the field again, or run snapshot -i before using an @ref.',
        },
      ),
      'no',
    );
  }
  return field;
}

/** Text typed before the field reports focus would land in whatever field has it, so an unfocused field refuses. */
async function waitForFocus(
  device: VegaDevice,
  elementId: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  const { settled } = await pollUntilSettled({
    probe: async () => await isElementFocused(device, elementId, signal),
    settled: (isFocused) => isFocused,
    timeoutMs: FIELD_REAPPEARS_MS,
    intervalMs: POLL_MS,
    ...(signal ? { signal } : {}),
  });
  if (!settled) {
    throw new AppError('COMMAND_FAILED', 'The fill field did not take focus on the Vega device', {
      deviceId: device.id,
      elementId,
      hint: 'Take a fresh snapshot and fill the field it reports.',
    });
  }
}

/**
 * Asks the toolkit about this element alone: a page source read costs the whole tree, and a search for the
 * focused element finds the keyboard's focused key first, since the keyboard keeps a focus of its own.
 */
async function isElementFocused(
  device: VegaDevice,
  elementId: number,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const attributes = await callVegaToolkit(
    device,
    'getAttributes',
    { id: elementId, attributes: ['focused'] },
    signal,
  );
  return (attributes as { focused?: unknown } | undefined)?.focused === true;
}

function hasKeyboardKey(element: XmlNode): boolean {
  return (
    KEYBOARD_KEY_TEST_IDS.some((testId) => element.attributes.test_id === testId) ||
    element.children.some(hasKeyboardKey)
  );
}

type ElementAtPoint = Readonly<{
  id: number;
  identifier: string | undefined;
  element: XmlNode;
  /** The app whose tree holds the element: whether a keyboard opens depends on that app's manifest. */
  appName: string | undefined;
}>;

/** Whether a node takes input: with `fieldsOnly` only an editable one counts. */
function hasActionableRole(attributes: XmlNode['attributes'], fieldsOnly: boolean): boolean {
  if (fieldsOnly) return attributes.editable === 'true';
  return (
    attributes.focusable === 'true' ||
    attributes.clickable === 'true' ||
    attributes.editable === 'true'
  );
}

/**
 * The smallest visible focusable, clickable or editable element containing the point, with the identity a snapshot
 * gives it. With `fieldsOnly` only an editable element counts, so a tree still showing the previous screen yields
 * nothing rather than a button there, and the keyboard dialog, which lies over the screen with a text box of its
 * own, is skipped.
 */
function actionableElementAt(
  root: XmlNode,
  point: Point,
  { fieldsOnly }: Readonly<{ fieldsOnly: boolean }> = { fieldsOnly: false },
): ElementAtPoint | undefined {
  let best: (ElementAtPoint & { area: number }) | undefined;
  const visit = (
    element: XmlNode,
    parent: XmlNode | undefined,
    appName: string | undefined,
  ): void => {
    if (fieldsOnly && element.name === 'app' && hasKeyboardKey(element)) return;
    const inApp = element.name === 'app' ? element.attributes.appName : appName;
    const { attributes } = element;
    const x = Number(attributes.x);
    const y = Number(attributes.y);
    const width = Number(attributes.width);
    const height = Number(attributes.height);
    const isVisible = width > 0 && height > 0 && attributes.alpha !== '0';
    const isActionable = hasActionableRole(attributes, fieldsOnly);
    const containsPoint =
      point.x >= x && point.x < x + width && point.y >= y && point.y < y + height;
    if (
      attributes.id &&
      isVisible &&
      isActionable &&
      containsPoint &&
      width * height < (best?.area ?? Infinity)
    ) {
      best = {
        id: Number(attributes.id),
        area: width * height,
        identifier: identityOf(element, parent),
        element,
        appName: inApp,
      };
    }
    for (const child of element.children) visit(child, element, inApp);
  };
  visit(root, undefined, undefined);
  return best;
}

/** As the snapshot names it: a wrapper's test id belongs to its only editable child (`moveFieldIdentityToEditable`). */
function identityOf(element: XmlNode, parent: XmlNode | undefined): string | undefined {
  if (element.attributes.test_id) return element.attributes.test_id;
  const editableSiblings = parent?.children.filter((child) => child.attributes.editable === 'true');
  return element.attributes.editable === 'true' && editableSiblings?.length === 1
    ? parent?.attributes.test_id || undefined
    : undefined;
}
