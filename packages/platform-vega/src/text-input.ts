import {
  requireExecSuccess,
  type ExecOptions,
  type ExecResult,
} from '@agent-device/host-kit/command';
import { Deadline, pollUntilSettled } from '@agent-device/host-kit/retry';
import type { ElementTextTarget } from '@agent-device/contracts/element-text-runtime';
import {
  AppError,
  createRequestCanceledError,
  discloseDispatch,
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
 * Focuses the field under the point, opens its keyboard if focus did not, and types; the field's own text is kept.
 * The tree reads empty for a moment after a keyboard closes, so the field is looked for again; text never goes to
 * whatever field happens to have focus instead.
 */
export async function fillVegaPoint(
  device: VegaDevice,
  point: Point,
  text: string,
  delayMs: number,
  target?: ElementTextTarget,
  signal?: AbortSignal,
): Promise<void> {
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
  await typeVegaText(device, text, delayMs, signal);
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
function deviceCommandOptions(signal: AbortSignal | undefined, typingMs = 0): ExecOptions {
  return {
    allowFailure: true,
    timeoutMs: VEGA_DEVICE_COMMAND_TIMEOUT_MS + typingMs,
    ...(signal ? { signal } : {}),
  };
}

function requireDeviceSuccess(result: ExecResult, device: VegaDevice, failure: string): void {
  requireExecSuccess(result, failure, { deviceId: device.id });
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
    deadline: Deadline.fromTimeoutMs(timeoutMs),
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
    deadline: Deadline.fromTimeoutMs(FIELD_REAPPEARS_MS),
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
        `No ${identifier} covers (${point.x}, ${point.y}) before input`,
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
    deadline: Deadline.fromTimeoutMs(FIELD_REAPPEARS_MS),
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
