import { AppError, type ReasonTable } from '@agent-device/kernel/errors';

export const KEYBOARD_PRESS_MODIFIERS = ['command', 'shift', 'control', 'option'] as const;
export type KeyboardPressModifier = (typeof KEYBOARD_PRESS_MODIFIERS)[number];

export const KEYBOARD_PRESS_NAMED_KEYS = [
  'escape',
  'tab',
  'return',
  'space',
  'delete',
  'forward-delete',
  'left',
  'right',
  'up',
  'down',
  'home',
  'end',
  'page-up',
  'page-down',
] as const;

export type KeyboardPress = Readonly<{ key: string; modifiers: readonly KeyboardPressModifier[] }>;

export function readKeyboardPress(key: unknown, modifiers: unknown): KeyboardPress {
  const rawKey = typeof key === 'string' ? key : '';
  const normalizedKey = rawKey === ' ' ? 'space' : rawKey.trim().toLowerCase();
  const literal = rawKey.length === 1 && /^[!-~]$/.test(rawKey);
  if (!literal && !KEYBOARD_PRESS_NAMED_KEYS.some((name) => name === normalizedKey)) {
    throw new AppError(
      'INVALID_ARGS',
      `keyboard press requires one printable ASCII key or a named key: ${KEYBOARD_PRESS_NAMED_KEYS.join(', ')}.`,
    );
  }
  return { key: literal ? rawKey : normalizedKey, modifiers: readKeyboardModifiers(modifiers) };
}

function readKeyboardModifiers(modifiers: unknown): KeyboardPressModifier[] {
  if (modifiers === undefined) return [];
  if (typeof modifiers !== 'string') {
    throw new AppError(
      'INVALID_ARGS',
      'keyboard press modifiers must be a comma-separated string.',
    );
  }
  const values: KeyboardPressModifier[] = [];
  for (const value of modifiers.split(',')) {
    const modifier = KEYBOARD_PRESS_MODIFIERS.find((name) => name === value.trim().toLowerCase());
    if (!modifier) {
      throw new AppError(
        'INVALID_ARGS',
        `Unknown keyboard press modifier. The supported modifiers are ${KEYBOARD_PRESS_MODIFIERS.join(', ')}.`,
      );
    }
    if (values.includes(modifier)) {
      throw new AppError('INVALID_ARGS', 'keyboard press modifiers must be distinct.');
    }
    values.push(modifier);
  }
  return values;
}

export function readOptionalInteger(
  record: Record<string, unknown>,
  key: string,
  options: { min?: number; max?: number } = {},
): number | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (!Number.isInteger(value)) {
    throw new AppError('INVALID_ARGS', `Expected ${key} to be an integer.`);
  }
  const numberValue = value as number;
  if (options.min !== undefined && numberValue < options.min) {
    throw new AppError('INVALID_ARGS', `Expected ${key} to be at least ${options.min}.`);
  }
  if (options.max !== undefined && numberValue > options.max) {
    throw new AppError('INVALID_ARGS', `Expected ${key} to be at most ${options.max}.`);
  }
  return numberValue;
}

export function readOptionalNumber(
  record: Record<string, unknown>,
  key: string,
  options: { min?: number; max?: number } = {},
): number | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new AppError('INVALID_ARGS', `Expected ${key} to be a finite number.`);
  }
  if (options.min !== undefined && value < options.min) {
    throw new AppError('INVALID_ARGS', `Expected ${key} to be at least ${options.min}.`);
  }
  if (options.max !== undefined && value > options.max) {
    throw new AppError('INVALID_ARGS', `Expected ${key} to be at most ${options.max}.`);
  }
  return value;
}

/**
 * Why an Android text channel refused to carry the text it was handed. Recovery routing keys on the
 * reason, never on the message: the message states the channel limit, the reason names which
 * recovery surfaces apply. The table lives here because every producer of these failures and the
 * replay boundary that rewrites their hint already evaluate this module.
 */
export const ANDROID_TEXT_CHANNEL_REASONS = {
  // The adb-shell fallback carries ASCII text only; a helper or provider channel is needed.
  shellTextUnsupported: {
    reason: 'android_shell_text_unsupported',
    commands: ['fill', 'type'],
  },
  // The test IME helper gave no evidence it attempted the dispatch, so nothing is proven typed.
  imeHelperNoAck: { reason: 'android_ime_helper_no_ack', commands: ['fill', 'type'] },
  // The test IME helper answered that it rejected the dispatch, so nothing was typed.
  imeHelperDispatchRejected: {
    reason: 'android_ime_helper_dispatch_rejected',
    commands: ['fill', 'type'],
  },
} as const satisfies ReasonTable<'android text channel'>;

/** Resolves a batch step command with the same whitespace and case rules on both peers. */
export function normalizeBatchCommandName(command: unknown): string {
  return typeof command === 'string' ? command.trim().toLowerCase() : '';
}
