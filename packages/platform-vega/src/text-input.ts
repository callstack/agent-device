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

/** The keyboard opens a moment after a field takes focus; text sent before then is dropped. */
const KEYBOARD_OPENS_ITSELF_MS = 1_200;
const KEYBOARD_OPENS_ON_SELECT_MS = 1_500;
const KEYBOARD_CLOSES_MS = 3_000;
const KEYBOARD_REDRAW_MS = 600;
const FIELD_REAPPEARS_MS = 3_000;
const POLL_MS = 120;

/** A key only the system keyboard dialog shows: the dialog is open while the toolkit can find it. */
const KEYBOARD_KEY_TEST_ID = 'key_Done';

const KEYBOARD_CLEAR_KEY_TEST_ID = 'key_Clear';

// A delete on an empty field does nothing, so over-sending is safe; at about 0.3 s a press this bounds a fill near 19 s.
const MAX_CLEAR_PRESSURES = 64;

const DELETE_PRESSURE_MS = 300;

type TextRun = { text: string; isUpperCase: boolean };
type Point = Readonly<{ x: number; y: number }>;
type VegaRect = Readonly<{ x: number; y: number; width: number; height: number }>;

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

/** Types into the focused field; `send_text` types lower case unless Shift is held, so capitals go as their own run. */
export async function typeVegaText(
  device: VegaDevice,
  text: string,
  delayMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const provider = resolveVegaToolProvider();
  const intervalMs = delayMs > 0 ? Math.round(delayMs) : undefined;
  for (const { text: run, isUpperCase } of splitByCase(text)) {
    if (signal?.aborted) throw createRequestCanceledError();
    requireDeviceSuccess(
      await provider.sendText(
        device.id,
        run,
        { holdShift: isUpperCase, ...(intervalMs === undefined ? {} : { intervalMs }) },
        deviceCommandOptions(signal, [...run].length * (intervalMs ?? 0)),
      ),
      device,
      'Failed to type text on the Vega device',
    );
  }
}

/**
 * `fill` with empty text is the clear primitive, so the clear runs even then. Text that cannot reach the
 * device is refused before the keyboard, focus or clear touch the field.
 */
export async function fillVegaPoint(
  device: VegaDevice,
  point: Point,
  text: string,
  delayMs: number,
  target?: ElementTextTarget,
  signal?: AbortSignal,
): Promise<void> {
  if (text.length > 0) await requireVegaTextRoute(device, signal);
  if (await isKeyboardOpen(device, signal)) await closeOpenKeyboard(device, signal);
  const elementId = await waitForFieldAt(device, point, target?.identifier, signal);
  await callVegaToolkit(device, 'setFocus', { id: elementId }, signal);
  await waitForFocus(device, elementId, signal);
  if (!(await waitForKeyboard(device, true, KEYBOARD_OPENS_ITSELF_MS, signal))) {
    await pressVegaTvRemote(device, 'select', undefined, signal);
    if (!(await waitForKeyboard(device, true, KEYBOARD_OPENS_ON_SELECT_MS, signal))) {
      throw new AppError('COMMAND_FAILED', 'The Vega keyboard did not open for the fill field', {
        deviceId: device.id,
        elementId,
        hint: 'Nothing was typed. Fill the field again once its screen has settled.',
      });
    }
  }
  await clearFocusedField(device, signal);
  if (text.length > 0) await typeVegaText(device, text, delayMs, signal);
}

/** `touch` reaches a keyboard key only by coordinates: the toolkit's `click` answers false for a key of another app's window. */
async function clearFocusedField(
  device: VegaDevice,
  signal: AbortSignal | undefined,
): Promise<void> {
  const clearKey = await findKeyboardKeyRect(device, KEYBOARD_CLEAR_KEY_TEST_ID, signal);
  if (clearKey) {
    requireDeviceSuccess(
      await resolveVegaToolProvider().touch(
        device.id,
        {
          x: Math.round(clearKey.x + clearKey.width / 2),
          y: Math.round(clearKey.y + clearKey.height / 2),
        },
        deviceCommandOptions(signal),
      ),
      device,
      'Failed to clear the Vega fill field',
    );
    return;
  }
  // The field's length cannot be read: the tree shows an empty field as its placeholder and truncates a long value.
  await pressVegaDeleteBurst(device, MAX_CLEAR_PRESSURES, signal);
}

/** Toolkit element ids are reissued on every redraw, so only a key's coordinates are stable enough to touch. */
async function findKeyboardKeyRect(
  device: VegaDevice,
  testId: string,
  signal: AbortSignal | undefined,
): Promise<VegaRect | undefined> {
  const root = parseVegaPageSource(await readVegaPageSource(device, signal));
  let found: VegaRect | undefined;
  const visit = (element: XmlNode): void => {
    if (found) return;
    if (element.attributes.test_id === testId) {
      found = rectOf(element.attributes);
    }
    for (const child of element.children) visit(child);
  };
  visit(root);
  return found;
}

function rectOf(attributes: Record<string, string | undefined>): VegaRect | undefined {
  const x = Number(attributes.x);
  const y = Number(attributes.y);
  const width = Number(attributes.width);
  const height = Number(attributes.height);
  return [x, y, width, height].every(Number.isFinite) && width > 0 && height > 0
    ? { x, y, width, height }
    : undefined;
}

/** The device rejects a repeat count on the key, so the burst is one shell loop: a command per press would spend it on round trips. */
async function pressVegaDeleteBurst(
  device: VegaDevice,
  pressures: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (signal?.aborted) throw createRequestCanceledError();
  requireDeviceSuccess(
    await resolveVegaToolProvider().pressDelete(
      device.id,
      pressures,
      deviceCommandOptions(signal, pressures * DELETE_PRESSURE_MS),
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

async function requireVegaTextRoute(
  device: VegaDevice,
  signal: AbortSignal | undefined,
): Promise<void> {
  try {
    await resolveVegaToolProvider().requireTextRoute(device.id, signal ? { signal } : undefined);
  } catch (error) {
    throw error instanceof AppError ? discloseDispatch(error, 'no') : error;
  }
}

/** Asks for the keyboard's own key rather than reading the whole page source. */
async function isKeyboardOpen(
  device: VegaDevice,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const id = await callVegaToolkit(
    device,
    'findObject',
    { selectorStrategy: 'UiSelector', args: { test_id: KEYBOARD_KEY_TEST_ID } },
    signal,
  );
  return typeof id === 'number' && id !== 0;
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
): Promise<number> {
  const { value: field } = await pollUntilSettled({
    probe: async () =>
      actionableElementAt(parseVegaPageSource(await readVegaPageSource(device, signal)), point, {
        fieldsOnly: true,
      }),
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
  return field.id;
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
    element.attributes.test_id === KEYBOARD_KEY_TEST_ID || element.children.some(hasKeyboardKey)
  );
}

type ElementAtPoint = Readonly<{ id: number; identifier: string | undefined }>;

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
  let best: { id: number; area: number; identifier: string | undefined } | undefined;
  const visit = (element: XmlNode, parent: XmlNode | undefined): void => {
    if (fieldsOnly && element.name === 'app' && hasKeyboardKey(element)) return;
    const { attributes } = element;
    const x = Number(attributes.x);
    const y = Number(attributes.y);
    const width = Number(attributes.width);
    const height = Number(attributes.height);
    const isVisible = width > 0 && height > 0 && attributes.alpha !== '0';
    const isActionable = fieldsOnly
      ? attributes.editable === 'true'
      : attributes.focusable === 'true' ||
        attributes.clickable === 'true' ||
        attributes.editable === 'true';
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
      };
    }
    for (const child of element.children) visit(child, element);
  };
  visit(root, undefined);
  return best && { id: best.id, identifier: best.identifier };
}

/** As the snapshot names it: a wrapper's test id belongs to its only editable child (`moveFieldIdentityToEditable`). */
function identityOf(element: XmlNode, parent: XmlNode | undefined): string | undefined {
  if (element.attributes.test_id) return element.attributes.test_id;
  const editableSiblings = parent?.children.filter((child) => child.attributes.editable === 'true');
  return element.attributes.editable === 'true' && editableSiblings?.length === 1
    ? parent?.attributes.test_id || undefined
    : undefined;
}
