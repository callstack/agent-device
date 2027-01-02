import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError, discloseDispatch } from '@agent-device/kernel/errors';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import { Deadline, pollUntilSettled } from '@agent-device/host-kit/retry';
import { containsPoint } from '@agent-device/kernel/rect';
import type { Rect } from '@agent-device/kernel/snapshot';
import {
  buildFillFailureDetails,
  isSensitiveFillDiagnosticNode,
  type AndroidFillVerification,
  type AndroidFillVerificationNode,
  type FillFailureDetails,
} from './fill-diagnostics.ts';
import { getAndroidKeyboardState } from './device-input-state.ts';
import { isAndroidInputMethodOwnedNode } from '@agent-device/contracts/android-input-ownership';
import { isFillableType } from '@agent-device/contracts/snapshot';
import { captureAndroidUiHierarchy } from './snapshot.ts';
import type { AndroidSnapshotBackendMetadata } from './snapshot-types.ts';
import type { AndroidHelperSessionOptions } from './snapshot-helper-types.ts';
import { type AndroidUiHierarchyEntry, type AndroidUiNodeMetadata } from './ui-hierarchy.ts';
import { ANDROID_WINDOW_TYPE_INPUT_METHOD } from './ui-hierarchy-node.ts';
import { androidRawClassMatchesPublishedType } from './ui-hierarchy-builder.ts';
import type { ElementTextTarget } from '@agent-device/contracts/element-text-runtime';
import type {
  FillUnconfirmedVerification,
  FillVerificationTarget,
} from '@agent-device/contracts/fill-evidence';

export type { AndroidFillVerification } from './fill-diagnostics.ts';

type AndroidFillVerificationCandidate = AndroidFillVerificationNode & {
  editText: boolean;
  /** The helper capped `text`, so it is a prefix and never a complete value. */
  textClipped: boolean;
};

type AndroidTextAtPointInspection = {
  targetInput: AndroidFillVerificationCandidate | null;
  actualInput: AndroidFillVerificationCandidate | null;
};

type AndroidTextAtPointScan = {
  focusedEdit: AndroidFillVerificationCandidate | null;
  editAtPoint: AndroidFillVerificationCandidate | null;
  anyAtPoint: AndroidFillVerificationCandidate | null;
};

/**
 * What the pre-read shows about the node the fill resolved. `absent` means no visible node with
 * its identity covers the point; `movedTo` names where one is visible instead. `unverified`
 * means the capture is not fresh enough to show either.
 */
export type AndroidResolvedFillTargetCheck =
  | { kind: 'covers_point' }
  | { kind: 'absent'; movedTo?: Rect }
  | { kind: 'unverified' };

type AndroidFillTargetCapture = {
  targetInput: AndroidFillVerificationNode | null;
  uniqueIdentity: boolean;
  /** Present only when the fill carried a resolved identity. */
  resolvedTarget?: AndroidResolvedFillTargetCheck;
};

type AndroidFillVerificationContext = {
  captureMetadata?: AndroidSnapshotBackendMetadata;
  activeInputMethodPackage?: string | null;
  inputMethodPackages?: ReadonlySet<string>;
};

type AndroidFillObservation = {
  nodes: readonly AndroidUiNodeMetadata[];
  windowContext?: AndroidFillVerificationContext;
  metadata?: AndroidSnapshotBackendMetadata;
};

function parseAndroidFillObservation(
  entries: Iterable<AndroidUiHierarchyEntry>,
  metadata?: AndroidSnapshotBackendMetadata,
): AndroidFillObservation {
  const nodes = Array.from(entries, ({ node }) => node);
  return { nodes, windowContext: androidFillWindowContext(nodes), metadata };
}

/**
 * The sampling rule that verifies a fill: a hierarchy sample every 150 ms until the typed text has
 * held for two consecutive samples or the deadline has passed, and the sample taken at the deadline
 * is the answer. The typed text reaches the accessibility tree when the app renders it, and a
 * React Native controlled input on a loaded emulator renders it late.
 */
const FILL_VERIFICATION_SAMPLE_INTERVAL_MS = 150;
const FILL_VERIFICATION_DEADLINE_MS = 1500;

export async function verifyAndroidFilledText(
  device: DeviceInfo,
  x: number,
  y: number,
  expected: string,
  helper: AndroidHelperSessionOptions = {},
  beforeCapture?: AndroidFillTargetCapture | null,
): Promise<AndroidFillVerification> {
  const deadline = Deadline.fromTimeoutMs(FILL_VERIFICATION_DEADLINE_MS);
  const capture = await captureAndroidUiHierarchy(device, { ...helper, idleWait: 'none' });
  let initialObservation: AndroidFillObservation | undefined = parseAndroidFillObservation(
    capture.entries,
    capture.metadata,
  );
  const context = await readAndroidFillVerificationContext(device, initialObservation);
  const { value } = await pollUntilSettled({
    probe: async () => {
      if (initialObservation) {
        const observation = initialObservation;
        initialObservation = undefined;
        return verifyAndroidFilledTextInObservation(
          observation,
          x,
          y,
          expected,
          context,
          beforeCapture,
        );
      }
      return await inspectAndroidFilledText(device, x, y, expected, context, helper, beforeCapture);
    },
    settled: (verification, previous) =>
      verification.reason === 'ime_capture' || (verification.ok && previous?.ok === true),
    deadline,
    intervalMs: FILL_VERIFICATION_SAMPLE_INTERVAL_MS,
  });
  return value;
}

export async function readAndroidTextAtPoint(
  device: DeviceInfo,
  x: number,
  y: number,
  helper: AndroidHelperSessionOptions & { target?: ElementTextTarget } = {},
): Promise<string | null> {
  return readAndroidTextAtPointInHierarchy(
    (await captureAndroidUiHierarchy(device, helper)).entries,
    x,
    y,
    helper.target,
  );
}

async function readAndroidFillTargetAtPoint(
  device: DeviceInfo,
  x: number,
  y: number,
  helper: AndroidHelperSessionOptions,
  resolvedTarget: ElementTextTarget | undefined,
): Promise<AndroidFillTargetCapture> {
  const capture = await captureAndroidUiHierarchy(device, { ...helper, idleWait: 'none' });
  const observation = parseAndroidFillObservation(capture.entries, capture.metadata);
  const context = await readAndroidFillVerificationContext(device, observation);
  const targetInput = inspectAndroidTextAtPoint(observation, x, y, context).targetInput;
  const fresh = completeFreshAndroidFillCapture(capture.metadata);
  return {
    targetInput,
    uniqueIdentity: fresh && uniqueAndroidFillTarget(observation.nodes, targetInput),
    ...(resolvedTarget?.identifier
      ? {
          resolvedTarget: fresh
            ? checkResolvedAndroidFillTarget(observation.nodes, resolvedTarget, x, y)
            : { kind: 'unverified' as const },
        }
      : {}),
  };
}

function androidNodeMatchesFillTarget(
  node: AndroidUiNodeMetadata,
  target: ElementTextTarget,
): boolean {
  return (
    node.resourceId === target.identifier &&
    (!target.bundleId || node.packageName === target.bundleId) &&
    (!target.type || androidRawClassMatchesPublishedType(node.className, target.type))
  );
}

/**
 * Whether a visible node with the resolved identity (resource id, package, class) still covers the
 * point. The class compares as the snapshot published it, so a Compose role fold matches its raw
 * container. A wrapper with that identity around the point passes. No visible match is `absent`: the
 * field left the screen, so whatever holds the point now is another node.
 */
function checkResolvedAndroidFillTarget(
  nodes: readonly AndroidUiNodeMetadata[],
  target: ElementTextTarget,
  x: number,
  y: number,
): AndroidResolvedFillTargetCheck {
  const matches = nodes.flatMap((node) =>
    node.rect && node.visibleToUser !== false && androidNodeMatchesFillTarget(node, target)
      ? [node.rect]
      : [],
  );
  if (matches.some((rect) => containsPoint(rect, x, y))) return { kind: 'covers_point' };
  return matches[0] ? { kind: 'absent', movedTo: matches[0] } : { kind: 'absent' };
}

export async function readAndroidFillTargetBeforeMutation(
  device: DeviceInfo,
  x: number,
  y: number,
  helper: AndroidHelperSessionOptions = {},
  resolvedTarget?: ElementTextTarget,
): Promise<AndroidFillTargetCapture | null> {
  try {
    return await readAndroidFillTargetAtPoint(device, x, y, helper, resolvedTarget);
  } catch (error) {
    emitDiagnostic({
      level: 'warn',
      phase: 'android_fill_pre_action_target_capture_failed',
      data: { error: error instanceof Error ? error.message : String(error) },
    });
    return null;
  }
}

export function completeAndroidFillVerification(
  expected: string,
  beforeTarget: AndroidFillVerification['targetInput'],
  verification: AndroidFillVerification | null,
): FillUnconfirmedVerification | undefined {
  if (verification?.ok) return undefined;
  const unconfirmed = verification
    ? buildAndroidFillUnconfirmedVerification(expected, beforeTarget, verification)
    : null;
  if (unconfirmed) return reportAndroidFillUnconfirmed(unconfirmed);
  throw discloseDispatch(
    new AppError(
      'COMMAND_FAILED',
      androidFillFailureMessage(verification),
      androidFillFailureDetails(expected, verification),
    ),
    'unknown',
  );
}

export function reportAndroidFillUnconfirmed(
  unconfirmed: FillUnconfirmedVerification,
): FillUnconfirmedVerification {
  emitDiagnostic({
    level: 'warn',
    phase: 'android_fill_verification_unconfirmed',
    data: { target: unconfirmed.target },
  });
  return unconfirmed;
}

/** Whether a failed fill left an observed field empty, showing its hint, or holding its old value. */
export function isAndroidFillCommitDropped(
  verification: AndroidFillVerification,
  beforeTarget: AndroidFillVerification['targetInput'],
): boolean {
  if (verification.ok) return false;
  const input = verification.actualInput;
  if (input && (input.hintShowing === true || input.text === null)) return true;
  const before = androidFillValueBefore(beforeTarget);
  return before !== null && verification.actual === before;
}

/**
 * Null for an empty field. Its hint is not an old value: a fill the app formats into the hint
 * string would read as a field that kept it.
 */
function androidFillValueBefore(
  beforeTarget: AndroidFillVerification['targetInput'],
): string | null {
  return beforeTarget ? observedAndroidValue(beforeTarget) || null : null;
}

export function buildAndroidFillUnconfirmedVerification(
  requested: string,
  beforeTarget: AndroidFillVerification['targetInput'],
  verification: AndroidFillVerification,
): FillUnconfirmedVerification | null {
  const afterTarget = verification.targetInput;
  const actualInput = verification.actualInput;
  if (
    // The unconfirmed soft-success exists for app-owned formatting that prevents raw equality.
    // Nothing formats the EMPTY value (#2063): residual text after a clear is a failed clear,
    // and the soft-success would also skip the second, bigger delete burst.
    requested.length === 0 ||
    verification.reason === 'ime_capture' ||
    isAndroidFillCommitDropped(verification, beforeTarget) ||
    !beforeTarget ||
    !afterTarget ||
    !actualInput ||
    isSensitiveFillDiagnosticNode(beforeTarget) ||
    isSensitiveFillDiagnosticNode(afterTarget) ||
    isSensitiveFillDiagnosticNode(actualInput) ||
    !sameAndroidFillTarget(beforeTarget, afterTarget) ||
    !sameAndroidFillTarget(beforeTarget, actualInput)
  ) {
    return null;
  }
  const target = toFillVerificationTarget(beforeTarget);
  return {
    verification: 'unconfirmed',
    requested,
    before: androidFillValueBefore(beforeTarget),
    after: verification.actual,
    target,
  };
}

export function verifyAndroidFilledTextInHierarchy(
  entries: Iterable<AndroidUiHierarchyEntry>,
  x: number,
  y: number,
  expected: string,
  context: AndroidFillVerificationContext = {},
  beforeCapture?: AndroidFillTargetCapture | null,
): AndroidFillVerification {
  return verifyAndroidFilledTextInObservation(
    parseAndroidFillObservation(entries, context.captureMetadata),
    x,
    y,
    expected,
    context,
    beforeCapture,
  );
}

function verifyAndroidFilledTextInObservation(
  observation: AndroidFillObservation,
  x: number,
  y: number,
  expected: string,
  context: AndroidFillVerificationContext,
  beforeCapture?: AndroidFillTargetCapture | null,
): AndroidFillVerification {
  const inspection = inspectAndroidTextAtPoint(
    observation,
    x,
    y,
    context,
    expected === '' &&
      beforeCapture?.uniqueIdentity &&
      completeFreshAndroidFillCapture(observation.metadata)
      ? beforeCapture.targetInput
      : undefined,
  );
  if (isAndroidImeCapture(inspection)) {
    return {
      ok: false,
      actual: inspection.actualInput?.text ?? null,
      reason: 'ime_capture',
      targetInput: inspection.targetInput,
      actualInput: inspection.actualInput,
    };
  }

  if (inspection.actualInput?.textClipped) {
    const clippedText = inspection.actualInput.text ?? '';
    // A value longer than the helper's text clip is observable only as its prefix.
    if (
      !inspection.actualInput.hintShowing &&
      expected.length > clippedText.length &&
      expected.startsWith(clippedText)
    ) {
      return {
        ok: true,
        actual: clippedText,
        reason: 'text_mismatch',
        targetInput: inspection.targetInput,
        actualInput: inspection.actualInput,
      };
    }
    // The clipped prefix is neither the value nor safe to echo into the failure.
    return {
      ok: false,
      actual: null,
      reason: 'text_mismatch',
      targetInput: inspection.targetInput,
      actualInput: { ...inspection.actualInput, text: null },
    };
  }
  return (
    maskedAndroidFillVerification(inspection, expected) ??
    textAndroidFillVerification(inspection, expected)
  );
}

export function readAndroidTextAtPointInHierarchy(
  entries: Iterable<AndroidUiHierarchyEntry>,
  x: number,
  y: number,
  target?: ElementTextTarget,
): string | null {
  const observation = parseAndroidFillObservation(entries);
  if (target?.identifier) {
    const matches = observation.nodes.filter((node) => androidNodeMatchesFillTarget(node, target));
    const candidates = matches.flatMap((node) => {
      const candidate = androidFillCandidateFromNode(node, {});
      return candidate ? [candidate] : [];
    });
    if (matches.length === 1 && candidates.length === 1) return completeText(candidates[0]!);
    const atPoint = candidates.filter((candidate) => containsPoint(candidate.rect, x, y));
    if (atPoint.length === 1) return completeText(atPoint[0]!);
  }
  // Reads are point-targeted: a focused sibling may be a different app field or an IME
  // composing surface, so it must not override the node that contains the requested point.
  const pointTarget = inspectAndroidTextAtPoint(observation, x, y).targetInput;
  if (
    !pointTarget ||
    (target?.bundleId && pointTarget.packageName !== target.bundleId) ||
    (target?.type && !androidRawClassMatchesPublishedType(pointTarget.className, target.type))
  )
    return null;
  return completeText(pointTarget);
}

function completeText(candidate: AndroidFillVerificationCandidate): string | null {
  return candidate.textClipped ? null : candidate.text;
}

export function androidFillFailureMessage(verification: AndroidFillVerification | null): string {
  if (verification?.reason === 'ime_capture') {
    return 'Android fill input was captured by the active keyboard instead of the app field';
  }
  if (verification?.reason === 'masked_unverified') {
    return 'Android fill verification could not confirm masked text value';
  }
  return 'Android fill verification failed';
}

export function androidFillFailureDetails(
  expected: string,
  verification: AndroidFillVerification | null,
): FillFailureDetails {
  const details = buildFillFailureDetails(expected, verification);
  if (verification?.reason === 'ime_capture') {
    details.hint =
      'The focused input belongs to the Android keyboard/IME, not the app field. Disable handwriting/stylus input or switch to a standard IME, then retry fill.';
  }
  return details;
}

async function inspectAndroidFilledText(
  device: DeviceInfo,
  x: number,
  y: number,
  expected: string,
  context: AndroidFillVerificationContext,
  helper: AndroidHelperSessionOptions,
  beforeCapture?: AndroidFillTargetCapture | null,
): Promise<AndroidFillVerification> {
  // Each delay samples the live hierarchy again — settling is what the samples observe, so they
  // share the helper session but never a capture.
  const capture = await captureAndroidUiHierarchy(device, { ...helper, idleWait: 'none' });
  return verifyAndroidFilledTextInObservation(
    parseAndroidFillObservation(capture.entries, capture.metadata),
    x,
    y,
    expected,
    context,
    beforeCapture,
  );
}

function completeFreshAndroidFillCapture(metadata?: AndroidSnapshotBackendMetadata): boolean {
  return (
    metadata?.rootPresent === true &&
    metadata.cacheInvalidated === true &&
    metadata.helperTruncated === false &&
    metadata.systemSurfaceOnly !== true &&
    metadata.missingRootWindowTypes?.length === 0
  );
}

function uniqueAndroidFillTarget(
  nodes: readonly AndroidUiNodeMetadata[],
  target: AndroidFillVerificationNode | null,
): boolean {
  if (!target?.resourceId || !target.packageName) return false;
  // Empty-field recovery requires the resource id to be unique across all classes in the package.
  const identity = { identifier: target.resourceId, bundleId: target.packageName };
  return nodes.filter((node) => androidNodeMatchesFillTarget(node, identity)).length === 1;
}

function inspectAndroidTextAtPoint(
  observation: AndroidFillObservation,
  x: number,
  y: number,
  context: AndroidFillVerificationContext = {},
  beforeTarget?: AndroidFillVerificationNode | null,
): AndroidTextAtPointInspection {
  const scan: AndroidTextAtPointScan = {
    focusedEdit: null,
    editAtPoint: null,
    anyAtPoint: null,
  };

  const { nodes } = observation;
  const observedContext = observation.windowContext ?? context;
  const candidates = nodes
    .map((node) => androidFillCandidateFromNode(node, observedContext))
    .filter((candidate) => candidate !== null);
  for (const candidate of candidates) {
    updateAndroidTextAtPointScan(scan, candidate, x, y);
  }
  const field = identifiedEmptyAndroidFillTarget(nodes, candidates, beforeTarget);
  return field ? { targetInput: field, actualInput: field } : androidTextAtPointInspection(scan);
}

function identifiedEmptyAndroidFillTarget(
  nodes: readonly AndroidUiNodeMetadata[],
  candidates: readonly AndroidFillVerificationCandidate[],
  beforeTarget?: AndroidFillVerificationNode | null,
): AndroidFillVerificationCandidate | null {
  if (
    !beforeTarget ||
    isSensitiveFillDiagnosticNode(beforeTarget) ||
    beforeTarget.inputMethodOwned ||
    !uniqueAndroidFillTarget(nodes, beforeTarget)
  ) {
    return null;
  }
  const field = candidates.find(
    (candidate) => candidate.editText && sameAndroidFillTarget(beforeTarget, candidate),
  );
  const focusedEdits = candidates.filter((candidate) => candidate.editText && candidate.focused);
  if (
    field &&
    focusedEdits.length === 1 &&
    field.focused &&
    field.className === beforeTarget.className &&
    !field.inputMethodOwned &&
    !isSensitiveFillDiagnosticNode(field) &&
    observedAndroidValue(field) === ''
  )
    return field;
  return null;
}

function isAndroidImeCapture(inspection: AndroidTextAtPointInspection): boolean {
  const { targetInput, actualInput } = inspection;
  if (!targetInput || !actualInput) return false;
  if (actualInput === targetInput) return false;
  return actualInput.inputMethodOwned && !targetInput.inputMethodOwned;
}

function maskedAndroidFillVerification(
  inspection: AndroidTextAtPointInspection,
  expected: string,
): AndroidFillVerification | null {
  const actualInput = inspection.actualInput;
  if (!actualInput || !isMaskedAndroidInput(actualInput)) return null;
  const actual = actualInput.text ?? null;
  const valueLength = Array.from(observedAndroidValue(actualInput)).length;
  const expectedLength = Array.from(expected).length;
  // A masked value only ever compares by length. The empty expectation accepts an observed
  // masked node with an empty VALUE: a masked field WITH content dumps its bullet run, so
  // emptiness is honest evidence — matching iOS, where clearing a secure field succeeds
  // unverified rather than failing after the clear worked.
  const matched =
    expectedLength === 0 ? valueLength === 0 : valueLength > 0 && valueLength === expectedLength;
  return {
    ok: matched,
    actual,
    reason: matched ? undefined : 'masked_unverified',
    masked: true,
    targetInput: inspection.targetInput,
    actualInput,
  };
}

function textAndroidFillVerification(
  inspection: AndroidTextAtPointInspection,
  expected: string,
): AndroidFillVerification {
  const actualInput = inspection.actualInput;
  return {
    // An observed input node is required before any match: an empty expectation accepts an
    // empty VALUE, and "no input at all" (wrong point, lost focus) must never read as one —
    // three empty samples of nothing would report a clear that never touched an app field.
    ok:
      actualInput !== null &&
      isAcceptableAndroidFillMatch(observedAndroidValue(actualInput), expected),
    // Raw dump text, for diagnostics — the hint-collapsed VALUE is only for matching.
    actual: actualInput?.text ?? null,
    reason: 'text_mismatch',
    targetInput: inspection.targetInput,
    actualInput,
  };
}

/**
 * An observed input's VALUE. The dump `text` is not it in two cases the verifiers must agree
 * on: an absent attribute is the empty value, and hint-only text is too — an empty field's
 * `getText()` returns its HINT on modern Android (the placeholder-as-value trap the Apple
 * runner solves with `treatingPlaceholderAsEmpty`); the helper's hint-showing fact is the only
 * way to tell that apart from a real value equal to the hint string (#2063).
 */
function observedAndroidValue(input: AndroidFillVerificationNode): string {
  if (input.hintShowing) return '';
  return input.text ?? '';
}

function isAcceptableAndroidFillMatch(value: string, expected: string): boolean {
  if (value === expected) {
    return true;
  }
  if (expected.length === 0) {
    // The clear request (#2063) matched exactly above or not at all; whitespace never
    // normalizes into emptiness.
    return false;
  }
  const normalizedValue = normalizeFillVerificationText(value);
  const normalizedExpected = normalizeFillVerificationText(expected);
  if (!normalizedValue || !normalizedExpected) {
    return false;
  }
  if (normalizedValue === normalizedExpected) {
    return true;
  }
  if (isSentenceAutocapitalizeMatch(normalizedValue, normalizedExpected)) {
    return true;
  }
  return false;
}

function normalizeFillVerificationText(value: string): string {
  return value.replaceAll(/\s+/g, ' ').trim();
}

function isSentenceAutocapitalizeMatch(actual: string, expected: string): boolean {
  if (actual.length !== expected.length || actual.length === 0) return false;
  if (actual.slice(1) !== expected.slice(1)) return false;
  const actualFirst = actual[0];
  const expectedFirst = expected[0];
  if (!actualFirst || !expectedFirst) return false;
  return (
    expectedFirst.toLowerCase() === expectedFirst && actualFirst === expectedFirst.toUpperCase()
  );
}

function androidFillCandidateFromNode(
  node: AndroidUiNodeMetadata,
  context: AndroidFillVerificationContext,
): AndroidFillVerificationCandidate | null {
  if (!node.rect) return null;
  const text = node.text ?? '';
  const area = Math.max(1, node.rect.width * node.rect.height);
  return {
    text: text || null,
    className: node.className,
    resourceId: node.resourceId,
    packageName: node.packageName,
    rect: node.rect,
    focused: node.focused ?? false,
    password: node.password === true,
    inputMethodOwned:
      context.inputMethodPackages?.has(node.packageName ?? '') === true ||
      isAndroidInputMethodOwnedNode({
        packageName: node.packageName,
        resourceId: node.resourceId,
        activeInputMethodPackage: context.activeInputMethodPackage,
      }),
    area,
    editText: isAndroidFillInput(node),
    textClipped: node.textClipped === true,
    hintShowing: node.hintShowing === true,
    placeholder: node.hint ?? null,
  };
}

async function readAndroidFillVerificationContext(
  device: DeviceInfo,
  observation: AndroidFillObservation,
): Promise<AndroidFillVerificationContext> {
  const context = observation.windowContext;
  if (context) return context;
  try {
    const state = await getAndroidKeyboardState(device);
    return { activeInputMethodPackage: state.inputMethodPackage };
  } catch (error) {
    emitDiagnostic({
      level: 'warn',
      phase: 'android_fill_verification_input_method_probe_failed',
      data: {
        error: error instanceof Error ? error.message : String(error),
      },
    });
    return {};
  }
}

function androidFillWindowContext(
  nodes: readonly AndroidUiNodeMetadata[],
): AndroidFillVerificationContext | undefined {
  if (!nodes.some((node) => node.windowType !== undefined)) return undefined;
  return {
    inputMethodPackages: new Set(
      nodes
        .filter((node) => node.windowType === ANDROID_WINDOW_TYPE_INPUT_METHOD)
        .flatMap((node) => (node.packageName ? [node.packageName] : [])),
    ),
  };
}

function updateAndroidTextAtPointScan(
  scan: AndroidTextAtPointScan,
  candidate: AndroidFillVerificationCandidate,
  x: number,
  y: number,
): void {
  const atPoint = containsPoint(candidate.rect, x, y);
  if (atPoint && candidate.editText) {
    scan.editAtPoint = smallerAndroidFillCandidate(scan.editAtPoint, candidate);
  }
  if (candidate.focused && candidate.editText) {
    scan.focusedEdit = smallerAndroidFillCandidate(scan.focusedEdit, candidate);
    return;
  }
  if (atPoint && candidate.text) {
    scan.anyAtPoint = smallerAndroidFillCandidate(scan.anyAtPoint, candidate);
  }
}

function smallerAndroidFillCandidate<T extends AndroidFillVerificationCandidate>(
  current: T | null,
  next: T,
): T {
  return current && current.area < next.area ? current : next;
}

function androidTextAtPointInspection(scan: AndroidTextAtPointScan): AndroidTextAtPointInspection {
  const targetInput = scan.editAtPoint ?? scan.anyAtPoint;
  const focusedInput = scan.focusedEdit?.text ? scan.focusedEdit : null;
  return {
    targetInput,
    actualInput: focusedInput ?? targetInput,
  };
}

/**
 * A field the keyboard moved off the fill point is found only as the focused input, so a field the
 * snapshot publishes by another class, such as an `AutoCompleteTextView`, has to count as one. A
 * dump without the helper's editable fact has only the class to go by.
 */
function isAndroidFillInput(node: AndroidUiNodeMetadata): boolean {
  const className = node.className ?? '';
  if (isEditTextClass(className)) return true;
  if (node.editable !== undefined) return node.editable;
  return className.trim() !== '' && isFillableType(className, 'android');
}

function isEditTextClass(className: string): boolean {
  const lower = className.toLowerCase();
  return lower.includes('edittext') || lower.includes('textfield');
}

function isMaskedAndroidInput(node: AndroidFillVerificationNode): boolean {
  return isSensitiveFillDiagnosticNode(node);
}

function sameAndroidFillTarget(
  before: AndroidFillVerificationNode,
  after: AndroidFillVerificationNode,
): boolean {
  if (before.resourceId || after.resourceId) {
    return before.resourceId === after.resourceId && before.packageName === after.packageName;
  }
  return (
    before.className === after.className &&
    before.packageName === after.packageName &&
    before.rect.x === after.rect.x &&
    before.rect.y === after.rect.y &&
    before.rect.width === after.rect.width &&
    before.rect.height === after.rect.height
  );
}

function toFillVerificationTarget(node: AndroidFillVerificationNode): FillVerificationTarget {
  return {
    resourceId: node.resourceId,
    className: node.className,
    packageName: node.packageName,
    rect: node.rect,
  };
}
