import type { KEYBOARD_PRESS_NAMED_KEYS } from '@agent-device/contracts/input-validation';
import { GESTURE_MAX_CONTACTS } from '@agent-device/contracts/gesture-plan-types';
import type { Point } from '@agent-device/kernel/snapshot';
import { runCmdBackground } from '@agent-device/host-kit/command';
import {
  type ReasonTable,
  AppError,
  createRequestCanceledError,
  discloseDispatch,
  type AppErrorDetails,
} from '@agent-device/kernel/errors';
import { buildSimctlArgsForAddress, type SimulatorAddress } from '../core/simctl.ts';
import { hasScopedAppleToolProvider } from '../core/tool-provider.ts';
import { selectedDisplayToolchain, type DisplayToolchain } from '../simulator-display/build.ts';
import { buildSimulatorInput } from './build.ts';

const INPUT_REASONS = {
  // The contact requires a local simulator.
  notLocal: { reason: 'simulator-contact-not-local' },
  // The input helper did not return a valid delivery report.
  noReport: { reason: 'no-report' },
  // The contact plan failed validation before dispatch.
  invalidPlan: { reason: 'invalid-plan' },
} as const satisfies ReasonTable<'simulator input'>;

type InputTarget = Readonly<{
  address: SimulatorAddress;
  /** The process that must be in front before dispatch. */
  expectedPid: number;
  signal?: AbortSignal;
  runtimeLifetime?: AbortSignal;
  beforeDispatch?: () => Promise<void>;
}>;

export type SimulatorContact = InputTarget &
  Readonly<{
    /** App points when viewport is provided, otherwise panel points. `ms` counts from the touch-down, which is the first point, at 0. */
    points: readonly Readonly<{
      x: number;
      y: number;
      ms: number;
      additional?: readonly Point[];
    }>[];
    /** Ends a scroll so that its content rests where the finger left it. Only the two end points count. */
    settledScroll: boolean;
    sharingPid?: number;
    viewport?: Readonly<{ width: number; height: number }>;
    rotation?: 'rot90' | 'rot270';
  }>;

/** What the helper proved. Anything but `none` may have acted on the app. */
type Delivery = 'none' | 'cancelled' | 'unconfirmed' | 'complete' | 'sent';
type Report = Readonly<{
  alert?: unknown;
  ok: boolean;
  delivery: Delivery;
  reason?: string;
  message?: string;
}>;

const DELIVERIES: readonly unknown[] = ['none', 'cancelled', 'unconfirmed', 'complete', 'sent'];
const MAX_POINTS = 2_000;
export const MAX_CONTACT_DURATION_MS = 10_000;
// RunnerSwipePointerPath adds travel to the requested hold before interpolating the endpoints.
export const SWIPE_TRAVEL_MS = 100;
const MAX_TIMELINE_MS = MAX_CONTACT_DURATION_MS + SWIPE_TRAVEL_MS;
const MAX_REPORT_CHARS = 16_384;
/** Above every limit of the helper itself: its start, its preparation, a settled scroll and its last report. */
const HELPER_MARGIN_MS = 25_000;
/** The helper ends its contact within 1.5 seconds of the end of its input, then reaps the sender. */
const STOP_MS = 5_000;
/** One separately confirmed edit: its focus and value reads, then up to 750 ms for the confirmation. */
const EDIT_STEP_MS = 1_000;
const KILL_GRACE_MS = 3_000;

const builds = new Map<string, Promise<string>>();

export async function prepareSimulatorContact(signal: AbortSignal): Promise<void> {
  await resolveSimulatorInput(signal);
}

export async function resolveSimulatorInput(signal?: AbortSignal) {
  signal?.throwIfAborted();
  const toolchain = selectedDisplayToolchain();
  const binary = await untilAborted(helperFor(toolchain), signal);
  return { binary, toolchain };
}

/**
 * Sends one contact to a local iOS Simulator without XCTest. It resolves only when the simulator reported
 * that the expected app got the touch and its lift (lift only on iOS 26.2). Every other end rejects and nothing is sent again:
 * `details.dispatched` is `no` when no touch was sent, and `unknown` when the app may have acted.
 *
 * An abort during the contact cancels the touch. The promise rejects once the helper has ended, not at once.
 */
export async function sendSimulatorContact(contact: SimulatorContact): Promise<void> {
  await sendPlan(contact, contactPlan(contact), contact.points.at(-1)!.ms);
}

type ViewportPoint = Point & { width: number; height: number };
export type WebField = Readonly<{
  webPid: number;
  label: string;
  point: ViewportPoint;
  secure: boolean;
  multiline?: true;
}>;
export type FillField =
  | Readonly<{ identifier: string; secure: boolean; multiline?: true }>
  | WebField;
function validField(field: FillField) {
  if (field.multiline && field.secure) return false;
  return 'webPid' in field
    ? Number.isSafeInteger(field.webPid) &&
        field.webPid > 0 &&
        !!field.label.trim() &&
        Number.isFinite(field.point.x) &&
        Number.isFinite(field.point.y)
    : !!field.identifier.trim();
}
export function validateSimulatorText(text: string, fill?: FillField, focus?: FillField) {
  const field = fill ?? focus;
  const multiline = field?.multiline && !field.secure;
  if (
    (!fill && !text) ||
    (fill && !validField(fill)) ||
    (fill?.secure && /[^ -~]/u.test(text)) ||
    text.length > 1024 ||
    /[\p{Cs}\p{Cc}\p{Zl}\p{Zp}]/u.test(multiline ? text.replaceAll('\n', '') : text)
  ) {
    throw notSent(
      new AppError(
        'INVALID_ARGS',
        'Use up to 1024 UTF-16 units without control characters except LF in multiline editors. Secure fill requires printable ASCII.',
      ),
    );
  }
}
export async function sendSimulatorFieldKey(
  target: InputTarget,
  field: FillField,
  action: ViewportPoint | (typeof KEYBOARD_PRESS_NAMED_KEYS)[number],
): Promise<void> {
  if (!validTarget(target) || !validField(field))
    throw notSent(
      new AppError('INVALID_ARGS', 'A keyboard action requires an identified app field.'),
    );
  await sendPlan(
    target,
    JSON.stringify({
      expectedPid: target.expectedPid,
      field,
      ...(typeof action === 'string' ? { key: action } : { dismissKey: action }),
    }),
    0,
    'sent',
  );
}

// Estimate paced delivery against the stock replacement window. Reserve time for
// the focus, selection and value reads around each event, including the last.
export function simulatorTextTiming(text: string, delayMs: number, field?: FillField) {
  if (delayMs === 0) return undefined;
  if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > 10_000 || text.length > 1024)
    throw notSent(
      new AppError(
        'INVALID_ARGS',
        'Use 0–10000 ms between characters and up to 1024 UTF-16 units.',
      ),
    );
  if (field?.multiline && 'webPid' in field)
    throw notSent(
      new AppError(
        'UNSUPPORTED_OPERATION',
        'Multiline WebKit editors require zero delay. Omit --delay-ms.',
      ),
    );
  const count = Array.from(new Intl.Segmenter().segment(text)).length;
  const durationMs = Math.max(0, count - 1) * delayMs + count * 50;
  if (durationMs > 16_000)
    throw notSent(
      new AppError(
        'INVALID_ARGS',
        'Delayed entry exceeds 16 seconds. Shorten the text or reduce --delay-ms.',
      ),
    );
  return { delayMs, durationMs };
}

export async function sendSimulatorText(
  target: InputTarget,
  text: string,
  edit?: ({ fill: FillField; focus?: never } | { focus?: FillField; fill?: never }) & {
    timing?: ReturnType<typeof simulatorTextTiming>;
  },
): Promise<void> {
  if (!validTarget(target))
    throw notSent(new AppError('INVALID_ARGS', 'Native typing requires a simulator and process.'));
  const { fill, focus } = edit ?? {};
  if (focus && (focus.secure || !validField(focus) || (!('webPid' in focus) && !focus.multiline)))
    throw notSent(new AppError('INVALID_ARGS', 'Invalid text focus.'));
  validateSimulatorText(text, fill, focus);
  const delayMs = edit?.timing?.delayMs;
  // The helper confirms secure and paced text piece by piece. There are never more pieces than UTF-16 units.
  const steps = fill?.secure || delayMs ? text.length : 0;
  await sendPlan(
    target,
    JSON.stringify({
      expectedPid: target.expectedPid,
      text,
      fill,
      focus,
      delayMs,
    }),
    steps * (EDIT_STEP_MS + (delayMs ?? 0)),
    'complete',
    fill?.secure,
  );
}

export type AlertChoice = {
  observation: unknown;
  label: string;
  pid: number;
  x: number;
  y: number;
};
export async function requestSimulatorAlert(
  target: SupervisorTarget,
  app: string,
  choice?: AlertChoice,
) {
  if (!choice) return (await sendPlan(target, JSON.stringify({ alert: app }), 0, 'none')).alert;
  const { pid, x, y } = choice;
  await sendPlan(
    { ...target, expectedPid: pid },
    JSON.stringify({
      alert: app,
      choice,
      expectedPid: pid,
      points: [
        [0, x, y],
        [50, x, y],
      ],
      settled: false,
    }),
    50,
  );
}

async function sendPlan(
  contact: SupervisorTarget,
  plan: string,
  durationMs: number,
  expected: Delivery = 'complete',
  secure = false,
): Promise<Report> {
  const { signal } = contact;
  if (hasScopedAppleToolProvider()) {
    throw notSent(
      new AppError('UNSUPPORTED_OPERATION', 'a native contact needs a simulator on this Mac', {
        reason: INPUT_REASONS.notLocal.reason,
      }),
    );
  }
  if (signal?.aborted) throw notSent(canceled());
  let toolchain: DisplayToolchain;
  let binary: string;
  try {
    ({ toolchain, binary } = await resolveSimulatorInput(signal));
    const preparation = contact.runtimeLifetime && warming.get(contact.runtimeLifetime);
    if (preparation && sameAddress(preparation.address, contact.address))
      await untilAborted(preparation.ready, signal);
  } catch (error) {
    throw error instanceof AppError ? notSent(error) : error;
  }
  const report = await runHelper(contact, { binary, toolchain, plan, durationMs });
  if (signal?.aborted) throw failureOf(report, canceled({ delivery: report.delivery }));
  if (report.ok && report.delivery === expected) return report;
  // A caller must never see secure text, whatever the helper wrote.
  const message = secure ? 'the secure text input failed' : report.message;
  throw failureOf(
    report,
    new AppError('COMMAND_FAILED', message ?? 'the simulator input failed', {
      reason: report.reason ?? INPUT_REASONS.noReport.reason,
      delivery: report.delivery,
      retriable: false,
    }),
  );
}

function notSent(error: AppError): AppError {
  return discloseDispatch(error, 'no');
}

function failureOf(report: Report, error: AppError): AppError {
  return discloseDispatch(error, report.delivery === 'none' ? 'no' : 'unknown');
}

function canceled(details: AppErrorDetails = {}): AppError {
  return createRequestCanceledError({ phase: 'simulator-contact', ...details });
}

function validTarget({ address: { udid }, expectedPid }: InputTarget): boolean {
  return (
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(udid) &&
    Number.isInteger(expectedPid) &&
    expectedPid > 0 &&
    expectedPid < 2 ** 31
  );
}

function contactPlan(contact: SimulatorContact): string {
  const { expectedPid, points, settledScroll } = contact;
  const first = points[0];
  const last = points.at(-1);
  const extra = first?.additional?.length ?? 0;
  const isValid =
    validTarget(contact) &&
    extra < GESTURE_MAX_CONTACTS &&
    (!settledScroll || extra === 0) &&
    points.length <= MAX_POINTS &&
    first?.ms === 0 &&
    last !== undefined &&
    last.ms > 0 &&
    last.ms <= MAX_TIMELINE_MS &&
    points.every(
      ({ x, y, ms, additional }, index) =>
        (additional?.length ?? 0) === extra &&
        (!additional ||
          additional.every(
            (p) => Number.isFinite(p.x) && Number.isFinite(p.y) && p.x >= 0 && p.y >= 0,
          )) &&
        Number.isFinite(x) &&
        Number.isFinite(y) &&
        x >= 0 &&
        y >= 0 &&
        ms >= (points[index - 1]?.ms ?? 0),
    ) &&
    !(settledScroll && first.x === last.x && first.y === last.y);
  if (!isValid) {
    throw notSent(
      new AppError(
        'INVALID_ARGS',
        `A simulator contact needs a UDID, an app process id, and 2 or more points with rising times from 0 to ${MAX_TIMELINE_MS} ms`,
        { reason: INPUT_REASONS.invalidPlan.reason },
      ),
    );
  }
  return JSON.stringify({
    expectedPid,
    sharingPid: contact.sharingPid,
    rotation: contact.rotation,
    viewport: contact.viewport && [contact.viewport.width, contact.viewport.height],
    points: points.map(({ x, y, ms, additional }) => {
      const row = [ms, x, y];
      if (additional) for (const p of additional) row.push(p.x, p.y);
      return row;
    }),
    settled: settledScroll,
  });
}

/** One build per toolchain, shared by its callers. An abort ends one wait and not the build of the others. */
function helperFor(toolchain: DisplayToolchain): Promise<string> {
  const running = builds.get(toolchain.key);
  if (running) return running;
  const build = buildSimulatorInput(toolchain);
  builds.set(toolchain.key, build);
  build.catch(() => builds.delete(toolchain.key));
  return build;
}

async function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return await work;
  const result = Promise.withResolvers<T>();
  void work.then(result.resolve, result.reject);
  const onAbort = () => result.reject(canceled());
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) onAbort();
  try {
    return await result.promise;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

type Helper = Readonly<{
  binary: string;
  toolchain: DisplayToolchain;
  plan: string;
  durationMs: number;
}>;
type Supervisor = ReturnType<typeof launchSupervisor>;

// A parked process holds no pending command. Each new plan needs fresh display,
// foreground and delivery checks.
const idle = new WeakMap<AbortSignal, Supervisor>();
const warming = new WeakMap<AbortSignal, { address: SimulatorAddress; ready: Promise<void> }>();
const IDLE_MS = 2500;

const PREPARE = '{"prepare":true}';
type SupervisorTarget = Omit<InputTarget, 'expectedPid'> & { expectedPid?: number };

// Prepare only the sender. No app, coordinates or input are known until the first real plan.
export async function prewarmSimulatorInput(
  address: SimulatorAddress,
  runtimeLifetime: AbortSignal,
) {
  if (runtimeLifetime.aborted || hasScopedAppleToolProvider() || idle.has(runtimeLifetime)) return;
  const pending = warming.get(runtimeLifetime);
  if (pending) return sameAddress(pending.address, address) ? pending.ready : undefined;
  const ready = prepareSender(address, runtimeLifetime).finally(() =>
    warming.delete(runtimeLifetime),
  );
  warming.set(runtimeLifetime, { address, ready });
  return ready;
}

async function prepareSender(address: SimulatorAddress, runtimeLifetime: AbortSignal) {
  const { toolchain, binary } = await resolveSimulatorInput(runtimeLifetime);
  if (runtimeLifetime.aborted || idle.has(runtimeLifetime)) return;
  await runHelper(
    { address, runtimeLifetime },
    { binary, toolchain, plan: PREPARE, durationMs: 0 },
  );
}

function launchSupervisor(contact: SupervisorTarget, helper: Helper) {
  const scope = contact.runtimeLifetime;
  const lifetime = new AbortController();
  const { child, wait } = runCmdBackground(
    'xcrun',
    buildSimctlArgsForAddress(contact.address, ['spawn', contact.address.udid, helper.binary]),
    {
      stdio: ['pipe', 'pipe', 'ignore'],
      captureOutput: false,
      allowFailure: true,
      envOverrides: { DEVELOPER_DIR: helper.toolchain.developerDir },
      signal: lifetime.signal,
      kill: { signal: 'SIGTERM', graceMs: KILL_GRACE_MS },
    },
  );
  child.stdout?.setEncoding('utf8');
  child.stdin?.on('error', () => {});
  let killTimer: NodeJS.Timeout | undefined;
  let idleTimer: NodeJS.Timeout | undefined;
  let exited = false;
  let notifyExit: (() => void) | undefined;
  const done = wait
    .catch(() => undefined)
    .then(() => {
      exited = true;
      notifyExit?.();
      clearTimeout(killTimer);
      detach();
    });
  // The active pass removes its own abort listener after parking.
  const retire = () => stop();
  function detach() {
    clearTimeout(idleTimer);
    scope?.removeEventListener('abort', retire);
    if (scope && idle.get(scope) === supervisor) idle.delete(scope);
  }
  function stop() {
    detach();
    if (exited) return;
    child.stdin?.end();
    killTimer ??= setTimeout(() => lifetime.abort(), STOP_MS);
  }
  const supervisor = {
    child,
    done,
    stop,
    detach,
    address: contact.address,
    expectedPid: contact.expectedPid,
    binary: helper.binary,
    async waitForReply(line: PromiseWithResolvers<void>) {
      if (exited) return;
      notifyExit = line.resolve;
      try {
        await line.promise;
      } finally {
        notifyExit = undefined;
      }
    },
    park() {
      if (!scope || scope.aborted || exited || killTimer || idle.has(scope)) return stop();
      idle.set(scope, supervisor);
      idleTimer = setTimeout(stop, IDLE_MS);
      scope.addEventListener('abort', retire, { once: true });
    },
  };
  return supervisor;
}

function takeSupervisor(contact: SupervisorTarget, helper: Helper) {
  const scope = contact.runtimeLifetime;
  const previous = scope && idle.get(scope);
  previous?.detach();
  let supervisor = previous;
  if (
    !supervisor ||
    !sameAddress(supervisor.address, contact.address) ||
    supervisor.binary !== helper.binary ||
    (supervisor.expectedPid !== undefined && supervisor.expectedPid !== contact.expectedPid)
  ) {
    previous?.stop();
    supervisor = launchSupervisor(contact, helper);
  }
  supervisor.expectedPid ??= contact.expectedPid;
  return supervisor;
}
function reusableReply(report: Report, scope?: AbortSignal, signal?: AbortSignal) {
  return !!(
    scope &&
    report.ok &&
    (report.delivery === 'complete' || report.delivery === 'sent' || report.delivery === 'none') &&
    !scope.aborted &&
    !signal?.aborted
  );
}
async function runHelper(contact: SupervisorTarget, helper: Helper): Promise<Report> {
  const { signal, runtimeLifetime: scope } = contact;
  if (signal?.aborted || scope?.aborted) return { ok: false, delivery: 'none', reason: 'stopped' };
  const supervisor = takeSupervisor(contact, helper);
  const { child, done, stop } = supervisor;
  let line = Promise.withResolvers<void>();
  let output = '';
  function receive(chunk: string) {
    if (output.length <= MAX_REPORT_CHARS) output += chunk;
    if (output.length > MAX_REPORT_CHARS) stop();
    else if (output.includes('\n')) line.resolve();
  }
  child.stdout?.on('data', receive);
  const deadline = setTimeout(stop, HELPER_MARGIN_MS + helper.durationMs);
  signal?.addEventListener('abort', stop, { once: true });
  scope?.addEventListener('abort', stop, { once: true });
  try {
    if (contact.beforeDispatch) {
      child.stdin?.write(`${PREPARE}\n`);
      await supervisor.waitForReply(line);
      const ack = readReport(output);
      if (!ack.ok || ack.delivery !== 'none') {
        stop();
        return { ok: false, delivery: 'none', reason: 'sender-not-ready' };
      }
      output = '';
      line = Promise.withResolvers<void>();
      await contact.beforeDispatch();
      if (!child.stdin?.writable || signal?.aborted || scope?.aborted) {
        stop();
        return { ok: false, delivery: 'none', reason: 'stopped' };
      }
    }
    child.stdin?.write(`${helper.plan}\n`);
    await supervisor.waitForReply(line);
    if (child.pid === undefined)
      return { ok: false, delivery: 'none', reason: 'helper-not-started' };
    const report = readReport(output);
    if (reusableReply(report, scope, signal)) {
      supervisor.park();
    } else {
      stop();
      await done;
    }
    return report;
  } catch (error) {
    stop();
    throw error;
  } finally {
    child.stdout?.off('data', receive);
    clearTimeout(deadline);
    signal?.removeEventListener('abort', stop);
    scope?.removeEventListener('abort', stop);
  }
}

function sameAddress(left: SimulatorAddress, right: SimulatorAddress) {
  return left.udid === right.udid && left.simulatorSetPath === right.simulatorSetPath;
}

/** Without a whole report nothing is known, so the touch counts as sent. */
function readReport(output: string): Report {
  const unknown: Report = {
    ok: false,
    delivery: 'unconfirmed',
    reason: INPUT_REASONS.noReport.reason,
    message: 'the simulator contact ended without a report; it may have acted',
  };
  if (output.length > MAX_REPORT_CHARS || !output.endsWith('\n')) return unknown;
  try {
    const report = JSON.parse(output) as Partial<Report> | null;
    const isReport =
      typeof report?.ok === 'boolean' &&
      DELIVERIES.includes(report.delivery) &&
      (report.ok || typeof report.reason === 'string');
    return isReport ? (report as Report) : unknown;
  } catch {
    return unknown;
  }
}
