import { readWithoutDispatch } from './owner.ts';
import {
  classifyAlertButtonRole,
  selectRankedAlertButtonByRole,
  type AlertAction,
  type AlertButtonRole,
  type AlertInfo,
} from '@agent-device/contracts/alert-contract';
import type { AlertRuntimeInput } from '@agent-device/contracts/alert-runtime';
import type {
  TreeAlertObservation,
  TreeAlertDriver,
} from '@agent-device/capture-kit/alert-tree-driver';
import {
  AppError,
  discloseDispatch,
  discloseDispatchAfterSteps,
} from '@agent-device/kernel/errors';
import { isRecord } from '@agent-device/kernel/record';

export type AlertChoice = Readonly<{
  observation: unknown;
  label: string;
  pid: number;
  x: number;
  y: number;
}>;
type Button = AlertChoice & { role: AlertButtonRole };
type Info = AlertInfo & { buttons: string[] };
type Candidate = { alert: Info; buttons: Button[] };

function validTitle(title: unknown, system: unknown): title is string | undefined {
  if (system) return typeof title === 'string' && !!title.trim();
  return title === undefined || typeof title === 'string';
}

function observe(value: unknown): TreeAlertObservation<Candidate> {
  if (value === null) return { kind: 'none' };
  if (
    !isRecord(value) ||
    !Number.isSafeInteger(value.pid) ||
    Number(value.pid) <= 0 ||
    !validTitle(value.title, value.system) ||
    typeof value.message !== 'string' ||
    typeof value.system !== 'boolean' ||
    !Array.isArray(value.buttons) ||
    !value.buttons.length
  )
    return { kind: 'undecided' };
  const buttons: Button[] = [];
  for (const item of value.buttons) {
    if (
      !isRecord(item) ||
      typeof item.label !== 'string' ||
      !item.label.trim() ||
      typeof item.x !== 'number' ||
      typeof item.y !== 'number' ||
      !Number.isFinite(item.x) ||
      !Number.isFinite(item.y)
    )
      return { kind: 'undecided' };
    buttons.push({
      pid: Number(value.pid),
      label: item.label,
      x: item.x,
      y: item.y,
      role: classifyAlertButtonRole(item.label),
      observation: value,
    });
  }
  const alert: Info = {
    platform: 'ios',
    source: value.system ? 'system-dialog' : 'native-dialog',
    ...(value.title?.trim() ? { title: value.title } : {}),
    message: value.message,
    buttons: buttons.map((b) => b.label),
  };
  return { kind: 'alert', candidate: { alert, buttons } };
}

export async function nativeAlert(
  action: AlertAction,
  input: AlertRuntimeInput,
  signal: AbortSignal,
  request: (app: string, choice?: AlertChoice) => Promise<unknown>,
) {
  const app = input.appBundleId;
  if (
    !app ||
    app === 'com.apple.springboard' ||
    input.surface === 'springboard' ||
    input.execution?.surface === 'springboard'
  )
    throw discloseDispatch(
      new AppError('UNSUPPORTED_OPERATION', 'Native alerts need an app session.'),
      'no',
    );
  const { runTreeAlertAction } = await import('@agent-device/capture-kit/alert-tree-driver');
  let dispatchedSteps = 0;
  const driver: TreeAlertDriver<unknown, Info, Button, Candidate, 'ios'> = {
    platform: 'ios',
    signal,
    timeoutMs: input.timeoutMs,
    capture: () => readWithoutDispatch(() => request(app)),
    findCandidate: observe,
    choose({ buttons }, role) {
      const exact =
        input.label === undefined ? undefined : buttons.filter((b) => b.label === input.label);
      const button = exact
        ? exact.length === 1
          ? exact[0]
          : null
        : selectRankedAlertButtonByRole(buttons, role);
      if (!button || (!exact && role === 'dismiss' && button.role === 'accept')) return null;
      return { kind: 'press', button };
    },
    async press(choice) {
      if (choice.kind !== 'press')
        throw new AppError('INTERNAL_ERROR', 'An alert requires a named button.');
      await request(app, choice.button);
      dispatchedSteps = 1;
    },
  };
  try {
    return await runTreeAlertAction(action, driver);
  } catch (error) {
    throw discloseDispatchAfterSteps(error, dispatchedSteps);
  }
}
