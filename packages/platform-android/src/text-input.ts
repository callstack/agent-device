/**
 * How text reaches the focused Android field: the routing between provider-native injection, the
 * bundled test IME, and the adb-shell fallback, plus the shell writer all three fall back to.
 * Pointer, key, and gesture actions stay in `input-actions.ts`; what the field ended up holding is
 * `fill-verification.ts`.
 */
import type {
  FillTargetIdentityEvidence,
  FillUnconfirmedVerification,
} from '@agent-device/contracts/fill-evidence';
import type { ElementTextTarget } from '@agent-device/contracts/element-text-runtime';
import type { Point, Rect } from '@agent-device/kernel/snapshot';
import { ANDROID_TEXT_CHANNEL_REASONS } from '@agent-device/contracts/command';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { ShellWord } from '@agent-device/kernel/device-shell';
import {
  AppError,
  discloseDispatch,
  discloseDispatchAfterSteps,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';

import {
  resolveAndroidAdbExecutor,
  resolveAndroidAdbProvider,
  resolveAndroidTextInjector,
  type AndroidTextInputAction,
} from './adb-executor.ts';
import { runAndroidShell, sleep } from './adb.ts';
import { getAndroidKeyboardState, type AndroidKeyboardState } from './device-input-state.ts';
import {
  buildAndroidFillUnconfirmedVerification,
  completeAndroidFillVerification,
  isAndroidFillCommitDropped,
  readAndroidFillTargetBeforeMutation,
  reportAndroidFillUnconfirmed,
  verifyAndroidFilledText,
  type AndroidFillVerification,
} from './fill-verification.ts';
import {
  chunkAndroidImeHelperText,
  clearAndroidImeHelperTextCommitted,
  isAndroidImeHelperPackage,
  selectAndroidImeHelperArtifact,
  sendAndroidImeHelperTextCommitted,
} from './ime-helper.ts';
import { getAndroidTestImeOwnership } from './ime-state.ts';
import { discloseAdbInputDispatch } from './adb-failure.ts';
import { focusAndroid, type AndroidInputDispatchOptions } from './input-actions.ts';
import type { AndroidHelperSessionOptions } from './snapshot-helper-types.ts';
import { holdAndroidSnapshotHelperSessionForOperation } from './snapshot-helper-session-lifecycle.ts';
import { getAndroidSnapshotHelperSessionDeviceKey } from './snapshot-helper-retirement.ts';

/**
 * `input text` truncates long strings in some app/IME states (#531), so ASCII is written in short
 * chunks rather than one command. Do not raise this to buy back spawns — the IME helper's batch
 * broadcast is the lever for that, and it does not truncate.
 */
const ANDROID_INPUT_TEXT_CHUNK_SIZE = 8;

function isAndroidBackspaceSequence(text: string): boolean {
  if (text.length === 0) return false;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) !== 0x08) return false;
  }
  return true;
}

export async function typeAndroid(device: DeviceInfo, text: string, delayMs = 0): Promise<void> {
  const providerText = resolveAndroidTextInjector(device);
  if (providerText) {
    await providerText({ action: 'type', text, delayMs });
    emitAndroidTextDiagnostic('type', 'provider-native', text);
    return;
  }
  const channel = await admitAndroidTextChannel(device, 'type', text);
  if (isAndroidBackspaceSequence(text)) {
    await deleteAndroidCharacters(device, text.length, delayMs);
    emitAndroidTextDiagnostic('type', 'adb-shell', text);
    return;
  }
  if (channel.backend === 'test-ime') {
    await typeAndroidImeHelper(device, channel.packageName, text, delayMs);
    return;
  }
  if (delayMs > 0 && Array.from(text).length > 1) {
    await typeAndroidShell(device, { action: 'type', text, chunkSize: 1, delayMs });
    return;
  }
  await typeAndroidShell(device, {
    action: 'type',
    text,
    chunkSize: ANDROID_INPUT_TEXT_CHUNK_SIZE,
    delayMs: 0,
  });
}

/**
 * Replaces the text of the field at the point. Outside a daemon session, the fill owns the helper
 * generation its reads start: the pre-read and the verification samples share one helper start and
 * one stop, and the helper is stopped before the fill returns. The held helper serves the fill's
 * reads only; the fill's own input stays off it.
 */
export async function fillAndroid(
  device: DeviceInfo,
  x: number,
  y: number,
  text: string,
  delayMs = 0,
  helper: AndroidHelperSessionOptions = {},
  resolvedTarget?: ElementTextTarget,
): Promise<
  (FillUnconfirmedVerification & FillTargetIdentityEvidence) | FillTargetIdentityEvidence | void
> {
  const fill = () => fillAndroidTarget(device, { x, y, text, delayMs }, helper, resolvedTarget);
  if (helper.helperSessionScope === 'daemon-session') return await fill();
  return await holdAndroidSnapshotHelperSessionForOperation(
    getAndroidSnapshotHelperSessionDeviceKey(device),
    fill,
  );
}

async function fillAndroidTarget(
  device: DeviceInfo,
  input: { x: number; y: number; text: string; delayMs: number },
  helper: AndroidHelperSessionOptions,
  resolvedTarget: ElementTextTarget | undefined,
): Promise<
  (FillUnconfirmedVerification & FillTargetIdentityEvidence) | FillTargetIdentityEvidence | void
> {
  const { x, y } = input;
  const preRead = await readAndroidFillTargetForInput(device, { x, y }, helper, resolvedTarget);
  const result = await fillAndroidAfterPreRead(device, input, helper, preRead.capture);
  if (!preRead.identityUnverified) return result;
  return { ...result, targetIdentity: 'unverified' };
}

async function fillAndroidAfterPreRead(
  device: DeviceInfo,
  input: { x: number; y: number; text: string; delayMs: number },
  helper: AndroidHelperSessionOptions,
  beforeCapture: Awaited<ReturnType<typeof readAndroidFillTargetBeforeMutation>>,
): Promise<FillUnconfirmedVerification | void> {
  const { x, y, text, delayMs } = input;
  const beforeTarget = beforeCapture?.targetInput ?? null;
  const providerText = resolveAndroidTextInjector(device);
  if (providerText) {
    await providerText({ action: 'fill', target: { x, y }, text, delayMs });
    emitAndroidTextDiagnostic('fill', 'provider-native', text);
    const verification = await verifyAndroidFilledText(device, x, y, text, helper);
    return completeAndroidFillVerification(text, beforeTarget, verification);
  }
  const inputDispatch = resolveAndroidFillInputDispatch(helper);
  const { runAndroidAutomationHelper } = await import('./automation-helper.ts');
  if (
    delayMs === 0 &&
    inputDispatch.channel !== 'adb-shell' &&
    (await runAndroidAutomationHelper(device, {
      action: 'input',
      input: { kind: 'fill', x, y, text },
    }))
  ) {
    emitAndroidTextDiagnostic('fill', 'android-helper', text);
    const verification = await verifyAndroidFilledText(device, x, y, text, helper, beforeCapture);
    return completeAndroidFillVerification(text, beforeTarget, verification);
  }
  let lastVerification: AndroidFillVerification | null = null;
  let dispatchedSteps = 0;
  try {
    for (const attempt of buildAndroidShellFillAttempts(delayMs)) {
      await focusAndroid(device, x, y, inputDispatch);
      dispatchedSteps += 1;
      const channel = await admitAndroidTextChannel(device, 'fill', text);
      if (channel.backend === 'test-ime') {
        const verification = await fillAndroidImeHelper(
          device,
          channel.packageName,
          input,
          beforeTarget,
          helper,
        );
        return completeAndroidFillVerification(text, beforeTarget, verification);
      }
      const verification = await runAndroidShellFillAttempt(
        device,
        { x, y, text, beforeTarget, attempt },
        helper,
      );
      lastVerification = verification;
      if (verification.ok) return;
      if (verification.reason === 'ime_capture') {
        return completeAndroidFillVerification(text, beforeTarget, verification);
      }
      const unconfirmed = buildAndroidFillUnconfirmedVerification(text, beforeTarget, verification);
      if (unconfirmed) return reportAndroidFillUnconfirmed(unconfirmed);
    }
  } catch (error) {
    throw discloseDispatchAfterSteps(error, dispatchedSteps);
  }

  return completeAndroidFillVerification(text, beforeTarget, lastVerification);
}

/** Only a daemon-session fill dispatches its input over the helper session. */
function resolveAndroidFillInputDispatch(
  helper: AndroidHelperSessionOptions,
): AndroidInputDispatchOptions {
  return helper.helperSessionScope === 'daemon-session' ? {} : { channel: 'adb-shell' };
}

type AndroidShellFillAttempt = {
  clearPadding: number;
  minClear: number;
  maxClear: number;
  chunkSize: number;
  inputDelayMs: number;
};

function buildAndroidShellFillAttempts(delayMs: number): AndroidShellFillAttempt[] {
  return [
    {
      clearPadding: 12,
      minClear: 8,
      maxClear: 48,
      chunkSize: delayMs > 0 ? 1 : ANDROID_INPUT_TEXT_CHUNK_SIZE,
      inputDelayMs: delayMs,
    },
    {
      clearPadding: 24,
      minClear: 16,
      maxClear: 96,
      chunkSize: delayMs > 0 ? 1 : 4,
      inputDelayMs: delayMs > 0 ? delayMs : 15,
    },
  ];
}

/** One clear-then-type pass on the adb-shell channel, verified against the requested text. */
async function runAndroidShellFillAttempt(
  device: DeviceInfo,
  input: {
    x: number;
    y: number;
    text: string;
    beforeTarget: AndroidFillVerification['targetInput'];
    attempt: AndroidShellFillAttempt;
  },
  helper: AndroidHelperSessionOptions,
): Promise<AndroidFillVerification> {
  const { x, y, text, beforeTarget, attempt } = input;
  await clearFocusedText(device, androidShellClearCount(text, beforeTarget, attempt));
  await typeAndroidShell(device, {
    action: 'fill',
    text,
    chunkSize: attempt.chunkSize,
    delayMs: attempt.inputDelayMs,
  });
  return verifyAndroidFilledText(device, x, y, text, helper);
}

/**
 * The delete burst must cover the OLD value. Sizing the empty clear (#2063) from the incoming
 * text would send the minimum burst and leave residue in any longer field, so it sizes from the
 * pre-mutation read instead — and assumes the attempt's worst case when that read could not see
 * the field.
 */
function androidShellClearCount(
  text: string,
  beforeTarget: AndroidFillVerification['targetInput'],
  attempt: AndroidShellFillAttempt,
): number {
  const textCodePointLength = Array.from(text).length;
  const clearBase =
    textCodePointLength > 0
      ? textCodePointLength + attempt.clearPadding
      : beforeTarget?.text
        ? Array.from(beforeTarget.text).length + attempt.clearPadding
        : attempt.maxClear;
  return clampCount(clearBase, attempt.minClear, attempt.maxClear);
}

/**
 * Which channel writes this text on this device, already admitted: the helper's package for the
 * broadcast, or the adb-shell channel once this text and the focused input pass its asserts. The
 * helper IME serves whenever it is the device's active input method — because this process
 * switched to it (the activation cache answers without a device read, off the packaged artifact's
 * manifest), or because a previous run left it active and the input-method read observes it. That
 * read precedes the shell asserts by construction: the ASCII limit belongs to the shell channel
 * alone, and the helper's batch broadcast carries any Unicode in one spawn instead of ceil(n/8)
 * `input text` chunks.
 */
async function admitAndroidTextChannel(
  device: DeviceInfo,
  action: AndroidTextInputAction,
  text: string,
): Promise<{ backend: 'test-ime'; packageName: string } | { backend: 'adb-shell' }> {
  const ownership = getAndroidTestImeOwnership(device);
  if (ownership) {
    if (ownership.rebindUnconfirmed) await confirmAndroidTestImeRebound(device);
    const artifact = await selectAndroidImeHelperArtifact(resolveAndroidAdbProvider(device));
    return { backend: 'test-ime', packageName: artifact.manifest.packageName };
  }
  const inputState = await readAndroidShellTextInputState(device, action);
  const packageName = inputState?.inputMethodPackage;
  if (isAndroidImeHelperPackage(packageName)) {
    return { backend: 'test-ime', packageName };
  }
  if (!(action === 'type' && isAndroidBackspaceSequence(text))) {
    assertAndroidShellTextSupported(text);
  }
  assertAndroidShellInputIsAppOwned(inputState, action);
  return { backend: 'adb-shell' };
}

/** Why the Android text routes refuse before any text is sent. */
const ANDROID_TEXT_ROUTE_REASONS = {
  // The test IME rebind could not be confirmed, so the focused field may have no input session.
  testImeRebindUnconfirmed: {
    reason: 'android_test_ime_rebind_unconfirmed',
    commands: ['type'],
  },
  // No visible node with the resolved identity covers the fill point.
  fillTargetMoved: { reason: 'android_fill_target_moved', commands: ['fill'] },
} as const satisfies ReasonTable<'fill'>;

/**
 * The pre-mutation read of the fill point. It refuses before any input when no visible node with
 * the resolved identity covers the point. A failed or stale pre-read cannot show that, and main
 * tolerates a failed pre-read, so the fill runs and reports its identity as unverified.
 */
async function readAndroidFillTargetForInput(
  device: DeviceInfo,
  point: Point,
  helper: AndroidHelperSessionOptions,
  resolvedTarget: ElementTextTarget | undefined,
) {
  const capture = await readAndroidFillTargetBeforeMutation(
    device,
    point.x,
    point.y,
    helper,
    resolvedTarget,
  );
  const check = capture?.resolvedTarget;
  if (resolvedTarget && check?.kind === 'absent') {
    throw androidFillTargetMovedError(point, resolvedTarget, check.movedTo);
  }
  return {
    capture,
    identityUnverified: !!resolvedTarget?.identifier && check?.kind !== 'covers_point',
  };
}

function androidFillTargetMovedError(
  point: Point,
  target: ElementTextTarget,
  movedTo: Rect | undefined,
) {
  return discloseDispatch(
    new AppError(
      'COMMAND_FAILED',
      `No visible ${target.identifier} covers (${point.x}, ${point.y}) before input`,
      {
        reason: ANDROID_TEXT_ROUTE_REASONS.fillTargetMoved.reason,
        identifier: target.identifier,
        point,
        ...(movedTo ? { movedToRect: movedTo } : {}),
        hint: 'Nothing was typed. Retry the fill with a selector so it resolves the field again, or run snapshot -i before using an @ref.',
      },
    ),
    'no',
  );
}

/**
 * Rebinds the test IME so the focused field gets a fresh input session, or throws: a helper whose
 * rebind went unconfirmed may hold no session, so no text may reach it.
 */
async function confirmAndroidTestImeRebound(device: DeviceInfo): Promise<void> {
  const { rebindAndroidTestIme } = await import('./ime-rebind.ts');
  const outcome = await rebindAndroidTestIme(device);
  if (outcome.kind === 'confirmed') return;
  throw new AppError(
    'COMMAND_FAILED',
    `Could not confirm the Android test IME rebind on ${device.name ?? device.id}.`,
    {
      reason: ANDROID_TEXT_ROUTE_REASONS.testImeRebindUnconfirmed.reason,
      rebindCause: outcome.kind === 'not-owned' ? 'not-owned' : outcome.cause,
      deviceId: device.id,
      hint: 'Close and reopen the session to restore the keyboard and reactivate the test IME.',
    },
  );
}

async function typeAndroidImeHelper(
  device: DeviceInfo,
  packageName: string,
  text: string,
  delayMs: number,
): Promise<void> {
  const adb = resolveAndroidAdbExecutor(device);
  const chunkLine = (line: string) => chunkAndroidImeText(line, delayMs);
  await sendAndroidTextSteps(device, planAndroidTextSteps(text, chunkLine, delayMs), {
    delayMs,
    sendChunk: (chunk) => sendAndroidImeHelperTextCommitted(adb, packageName, chunk),
  });
  emitAndroidTextDiagnostic('type', 'test-ime', text);
}

/** A paced entry commits one code point per broadcast; an unpaced one fills each broadcast. */
function chunkAndroidImeText(text: string, delayMs: number): string[] {
  return delayMs > 0 ? chunkAndroidInputText(text, 1) : chunkAndroidImeHelperText(text);
}

async function fillAndroidImeHelper(
  device: DeviceInfo,
  packageName: string,
  input: { x: number; y: number; text: string; delayMs: number },
  beforeTarget: AndroidFillVerification['targetInput'],
  helper: AndroidHelperSessionOptions,
): Promise<AndroidFillVerification> {
  const { x, y, text, delayMs } = input;
  const adb = resolveAndroidAdbExecutor(device);
  let dispatchedSteps = 0;
  // Text chunks of the current attempt that the helper acked as committed. The clear is not one of
  // them: its ack says nothing about where this attempt's text can go.
  let ackedTextChunks = 0;
  const attemptFill = async (): Promise<AndroidFillVerification> => {
    ackedTextChunks = 0;
    try {
      await clearAndroidImeHelperTextCommitted(adb, packageName);
    } catch (error) {
      if (
        isImeDispatchRejection(error, 'commit-returned-false') &&
        error.details?.attemptedUtf16 === 0
      ) {
        const observed = await verifyAndroidFilledText(device, x, y, text, helper);
        if (observed.ok) return observed;
      }
      throw error;
    }
    dispatchedSteps += 1;
    if (text) {
      // Dispatched in code-point-safe chunks within the helper's declared byte bound; every chunk
      // must ack as committed. Field content stays owned by the single read-back below.
      for (const piece of chunkAndroidImeText(text, delayMs)) {
        if (delayMs > 0 && ackedTextChunks > 0) await sleep(delayMs);
        await sendAndroidImeHelperTextCommitted(adb, packageName, piece);
        dispatchedSteps += 1;
        ackedTextChunks += 1;
      }
    }
    return await verifyAndroidFilledText(device, x, y, text, helper);
  };
  const attemptFillWithRetry = async (): Promise<AndroidFillVerification> => {
    let first: AndroidFillVerification | undefined;
    try {
      first = await attemptFill();
    } catch (error) {
      // The rebind below is the recovery for a dispatch the editor never took, so it covers both
      // rejection kinds even when the clear ahead of them committed: `dispatchedSteps` counts that
      // clear and must not gate the recovery. Text the helper already acked as committed ends the
      // fill instead, and a rejection thrown by the retried attempt escapes unwrapped: one retry.
      const canRetry =
        isImeDispatchRejection(error, 'commit-returned-false') ||
        (ackedTextChunks === 0 && isImeDispatchRejection(error, 'no-input-connection'));
      if (!canRetry) {
        throw error;
      }
    }
    if (first && (first.ok || buildAndroidFillUnconfirmedVerification(text, beforeTarget, first))) {
      return first;
    }
    // The caller focused the target while resolving the channel; the retry re-focuses because it
    // covers the rare not-yet-bound InputConnection right after focus. A commit none of which
    // reached the field may also have gone to a stale input session, which only a rebind replaces.
    if (
      first ? isAndroidFillCommitDropped(first, beforeTarget) : getAndroidTestImeOwnership(device)
    ) {
      await confirmAndroidTestImeRebound(device);
    }
    await focusAndroid(device, x, y, resolveAndroidFillInputDispatch(helper));
    dispatchedSteps += 1;
    return await attemptFill();
  };
  let verification: AndroidFillVerification;
  try {
    verification = await attemptFillWithRetry();
  } catch (error) {
    throw discloseDispatchAfterSteps(error, dispatchedSteps);
  }
  emitAndroidTextDiagnostic('fill', 'test-ime', text);
  return verification;
}

function isImeDispatchRejection(
  error: unknown,
  kind: 'commit-returned-false' | 'no-input-connection',
): error is AppError {
  return (
    error instanceof AppError &&
    error.details?.reason === ANDROID_TEXT_CHANNEL_REASONS.imeHelperDispatchRejected.reason &&
    error.details.dispatchKind === kind
  );
}

async function typeAndroidShell(
  device: DeviceInfo,
  options: { action: AndroidTextInputAction; text: string; chunkSize: number; delayMs: number },
): Promise<void> {
  await sendAndroidTextSteps(
    device,
    planAndroidTextSteps(
      options.text,
      (line) => chunkAndroidShellText(line, options.chunkSize),
      options.delayMs,
    ),
    {
      delayMs: options.delayMs,
      sendChunk: async (chunk) => {
        try {
          await typeAndroidShellChunk(device, chunk);
        } catch (error) {
          throw discloseAdbInputDispatch(error);
        }
      },
    },
  );
  emitAndroidTextDiagnostic(options.action, 'adb-shell', options.text);
}

/**
 * One step of multi-line text entry: a chunk of one line (empty for an empty line, which sends
 * nothing), or the ENTER keyevent between lines. A chunk pauses after itself unless it ends the text.
 */
type AndroidTextStep = { kind: 'chunk'; text: string; pauseAfter: boolean } | { kind: 'enter' };

function planAndroidTextSteps(
  text: string,
  chunkLine: (line: string) => string[],
  delayMs: number,
): AndroidTextStep[] {
  const parts = text.split('\n');
  return parts.flatMap((part, partIndex) => {
    const chunks = chunkLine(part);
    const lastPart = partIndex + 1 === parts.length;
    const chunkSteps = chunks.map((chunk, chunkIndex): AndroidTextStep => ({
      kind: 'chunk',
      text: chunk,
      pauseAfter: delayMs > 0 && !(lastPart && chunkIndex + 1 === chunks.length),
    }));
    return lastPart ? chunkSteps : [...chunkSteps, { kind: 'enter' }];
  });
}

/** Each non-empty chunk and each ENTER is one dispatched step of the series. */
async function sendAndroidTextSteps(
  device: DeviceInfo,
  steps: readonly AndroidTextStep[],
  options: { delayMs: number; sendChunk: (chunk: string) => Promise<void> },
): Promise<void> {
  let dispatchedSteps = 0;
  try {
    for (const step of steps) {
      if (step.kind === 'enter') {
        await pressAndroidEnterKey(device);
        dispatchedSteps += 1;
        continue;
      }
      if (step.text) {
        await options.sendChunk(step.text);
        dispatchedSteps += 1;
      }
      if (step.pauseAfter) await sleep(options.delayMs);
    }
  } catch (error) {
    throw discloseDispatchAfterSteps(error, dispatchedSteps);
  }
}

async function pressAndroidEnterKey(device: DeviceInfo): Promise<void> {
  try {
    await runAndroidShell(device, ['input', 'keyevent', 'ENTER']);
  } catch (error) {
    throw discloseAdbInputDispatch(error);
  }
}

async function typeAndroidShellChunk(device: DeviceInfo, text: string): Promise<void> {
  try {
    await runAndroidShell(device, ['input', 'text', encodeAndroidInputText(text)]);
  } catch (error) {
    if (isAndroidInputTextUnsupported(error)) {
      throw unsupportedAndroidShellTextError(text, error);
    }
    throw error;
  }
}

async function deleteAndroidCharacters(
  device: DeviceInfo,
  count: number,
  delayMs = 0,
): Promise<void> {
  const deletes = Math.max(0, count);
  if (deletes === 0) return;
  let dispatchedSteps = 0;
  const dispatchKeyevent = async (words: readonly ShellWord[]) => {
    try {
      await runAndroidShell(device, words);
    } catch (error) {
      throw discloseAdbInputDispatch(error);
    }
  };
  try {
    if (delayMs > 0) {
      for (let i = 0; i < deletes; i++) {
        await dispatchKeyevent(['input', 'keyevent', 'KEYCODE_DEL']);
        dispatchedSteps += 1;
        if (i + 1 < deletes) await sleep(delayMs);
      }
      return;
    }
    const batchSize = 24;
    for (let i = 0; i < deletes; i += batchSize) {
      const size = Math.min(batchSize, deletes - i);
      await dispatchKeyevent(['input', 'keyevent', ...Array(size).fill('KEYCODE_DEL')]);
      dispatchedSteps += 1;
    }
  } catch (error) {
    throw discloseDispatchAfterSteps(error, dispatchedSteps);
  }
}

async function clearFocusedText(device: DeviceInfo, count: number): Promise<void> {
  const deletes = Math.max(0, count);
  const batchSize = 24;
  let dispatchedSteps = 0;
  try {
    await runAndroidShell(device, ['input', 'keyevent', 'KEYCODE_MOVE_END'], {
      allowFailure: true,
    });
    dispatchedSteps += 1;
    for (let i = 0; i < deletes; i += batchSize) {
      const size = Math.min(batchSize, deletes - i);
      await runAndroidShell(device, ['input', 'keyevent', ...Array(size).fill('KEYCODE_DEL')], {
        allowFailure: true,
      });
      dispatchedSteps += 1;
    }
  } catch (error) {
    throw discloseDispatchAfterSteps(error, dispatchedSteps);
  }
}

/**
 * Reads the device's input-method state for a text-entry decision, or `null` when the probe itself
 * fails. A failed probe is not a refusal: the shell path has always continued without this evidence
 * rather than blocking text entry on a diagnostic read.
 */
async function readAndroidShellTextInputState(
  device: DeviceInfo,
  action: AndroidTextInputAction,
): Promise<AndroidKeyboardState | null> {
  try {
    return await getAndroidKeyboardState(device);
  } catch (error) {
    emitDiagnostic({
      level: 'warn',
      phase: 'android_input_ownership_probe_failed',
      data: {
        action,
        error: error instanceof Error ? error.message : String(error),
      },
    });
    return null;
  }
}

function assertAndroidShellInputIsAppOwned(
  state: AndroidKeyboardState | null,
  action: AndroidTextInputAction,
): void {
  if (!state || state.inputOwner !== 'ime') return;
  throw new AppError(
    'COMMAND_FAILED',
    'KEYBOARD_OVERLAY_BLOCKING: Android text input is blocked because the focused input belongs to the active keyboard/IME.',
    {
      failureReason: 'ime_capture',
      action,
      inputOwner: state.inputOwner,
      inputType: state.inputType,
      type: state.type,
      inputMethodPackage: state.inputMethodPackage,
      focusedPackage: state.focusedPackage,
      focusedResourceId: state.focusedResourceId,
      nextAction:
        'Focused input appears to be owned by the keyboard/IME; dismiss or change the IME before retrying text entry.',
    },
  );
}

function assertAndroidShellTextSupported(text: string): void {
  if (isAndroidShellTextSupported(text)) return;
  throw unsupportedAndroidShellTextError(text);
}

function isAndroidShellTextSupported(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0);
    if (code === undefined) continue;
    if (char === '\n') continue;
    if (code < 0x20 || code > 0x7e) {
      return false;
    }
  }
  return true;
}

function chunkAndroidShellText(text: string, chunkSize: number): string[] {
  // Each input text call decodes %s as a space. Split literal pairs before encoding real spaces.
  return text.split(/(?<=%)(?=s)/).flatMap((part) => chunkAndroidInputText(part, chunkSize));
}

function encodeAndroidInputText(text: string): string {
  // Android shell input uses `%s` as the escaped token for spaces.
  return text.replaceAll(' ', '%s');
}

function isAndroidInputTextUnsupported(error: unknown): boolean {
  if (!(error instanceof AppError)) return false;
  if (error.code !== 'COMMAND_FAILED') return false;
  const rawStderr = error.details?.stderr;
  const stderr = (typeof rawStderr === 'string' ? rawStderr : '').toLowerCase();
  if (stderr.includes("exception occurred while executing 'text'")) return true;
  if (stderr.includes('nullpointerexception') && stderr.includes('inputshellcommand.sendtext'))
    return true;
  return false;
}

/**
 * The direct-interaction route's recovery (`open`, then a failing `fill`/`press`). The replay
 * failure boundary replaces it for flow runs off the typed reason below, so a flow caller is
 * never sent to a flag only `open` accepts.
 */
export const ANDROID_TEST_IME_OPEN_HINT =
  'On emulators the test IME activates automatically; on real devices pass `open --test-ime` to enable it (see `agent-device doctor` for the current IME state).';

function unsupportedAndroidShellTextError(text: string, cause?: unknown): AppError {
  return new AppError(
    'COMMAND_FAILED',
    'Android text input requires provider-native text injection or the bundled test IME helper for non-ASCII/control characters; the adb-shell fallback supports ASCII text only.',
    {
      backend: 'adb-shell',
      reason: ANDROID_TEXT_CHANNEL_REASONS.shellTextUnsupported.reason,
      textLength: Array.from(text).length,
      textPreview: text.slice(0, 32),
      // The direct-interaction route's recovery. The replay failure boundary rewrites it
      // off the typed reason (`ANDROID_TEST_IME_FLOW_HINT`), so a flow caller is never
      // sent to a flag only `open` accepts.
      hint: ANDROID_TEST_IME_OPEN_HINT,
    },
    cause instanceof Error ? cause : undefined,
  );
}

function chunkAndroidInputText(text: string, chunkSize: number): string[] {
  const size = Math.max(1, Math.floor(chunkSize));
  const chunks: string[] = [];
  const chars = Array.from(text);
  for (let i = 0; i < chars.length; i += size) {
    chunks.push(chars.slice(i, i + size).join(''));
  }
  return chunks.length > 0 ? chunks : [''];
}

function emitAndroidTextDiagnostic(
  action: AndroidTextInputAction,
  backend: 'provider-native' | 'adb-shell' | 'test-ime' | 'android-helper',
  text: string,
): void {
  emitDiagnostic({
    phase: 'android_text_injection',
    data: { action, backend, textLength: Array.from(text).length },
  });
}

function clampCount(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}
