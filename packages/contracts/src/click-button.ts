import { AppError } from '@agent-device/kernel/errors';

export const CLICK_BUTTONS = ['primary', 'secondary', 'middle'] as const;
export type ClickButton = (typeof CLICK_BUTTONS)[number];

/** The values of `TouchWarningReason`. They are here because the output schema loads this file already. */
export const TOUCH_WARNING_REASONS = ['floating_bar_may_take_touch', 'target_disabled'] as const;

type ClickButtonFlags = {
  clickButton?: ClickButton;
};

export function resolveClickButton(flags: ClickButtonFlags | undefined): ClickButton {
  return flags?.clickButton ?? 'primary';
}

export function getClickButtonValidationError(options: {
  commandLabel: string;
  platform: string;
  button: ClickButton;
  count?: number;
  intervalMs?: number;
  holdMs?: number;
  jitterPx?: number;
  doubleTap?: boolean;
}): AppError | null {
  if (options.button === 'primary') {
    return null;
  }
  if (options.commandLabel !== 'click') {
    return new AppError('INVALID_ARGS', '--button is supported only for click');
  }
  if (options.platform !== 'macos' && options.platform !== 'linux') {
    return new AppError(
      'UNSUPPORTED_OPERATION',
      `click --button ${options.button} is supported only on macOS and Linux`,
    );
  }
  if (options.platform === 'macos' && options.button === 'middle') {
    return new AppError(
      'UNSUPPORTED_OPERATION',
      'click --button middle is not supported by the macOS runner yet',
    );
  }
  if (
    typeof options.count === 'number' ||
    typeof options.intervalMs === 'number' ||
    typeof options.holdMs === 'number' ||
    typeof options.jitterPx === 'number' ||
    options.doubleTap === true
  ) {
    return new AppError(
      'INVALID_ARGS',
      `click --button ${options.button} does not support repeat or gesture modifier flags`,
    );
  }
  return null;
}

export function buttonTag(button: ClickButton): Partial<{ button: ClickButton }> {
  return button === 'primary' ? {} : { button };
}
