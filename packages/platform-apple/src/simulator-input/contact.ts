import type { TextPlan } from './text.ts';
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
  // The simulator could not verify the focused field and selection before typing.
  typing: { reason: 'typing-unproven' },
  // A selection or edit may have reached the field. Check the field before trying again.
  edit: { reason: 'edit-unconfirmed' },
  // The simulator could not verify the focused field before sending the key.
  key: { reason: 'keyboard_press_unavailable' },
  // AX could not distinguish a placeholder from a real value.
  ambiguousClear: { reason: 'clear-placeholder-ambiguous' },
  // A secure edit failed. Do not copy any helper diagnostics into the error.
  secure: { reason: 'secure-edit-failed' },
  // The contact requires a local simulator.
  notLocal: { reason: 'simulator-contact-not-local' },
  // The input helper did not return a valid delivery report.
  noReport: { reason: 'no-report' },
  // The final receiver check did not finish in time. No input was sent.
  expired: { reason: 'receiver-expired' },
  // The contact plan failed validation before dispatch.
  invalidPlan: { reason: 'invalid-plan' },
} as const satisfies ReasonTable<'simulator input'>;

type InputTarget = Readonly<{
  address: SimulatorAddress;
  /** The process that must be in front before dispatch. */
  expectedPid: number;
  signal?: AbortSignal;
  runtimeLifetime?: AbortSignal;
  beforeDispatch?: (signal: AbortSignal) => Promise<void>;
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
    settledScroll?: boolean;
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
/** Above every limit of the helper itself: its start, its preparation, a contact and its last report. */
const HELPER_MARGIN_MS = 25_000;
/** The helper ends its contact within 1.5 seconds of the end of its input, then reaps the sender. */
const STOP_MS = 5_000;
const KILL_GRACE_MS = 3_000;

const builds = new Map<string, Promise<string>>();

async function resolveSimulatorInput(signal?: AbortSignal) {
  signal?.throwIfAborted();
  const toolchain = selectedDisplayToolchain();
  const binary = await untilAborted(helperFor(toolchain), signal);
  return { binary, toolchain };
}

/**
 * Sends one contact to a local iOS Simulator without XCTest. It resolves only when the simulator reported
 * delivery to the expected app. Anonymous receipts count fingers by PID, with only lifts on iOS
 * 26.2 and 26.5. They cannot prove each finger's identity. Failures never retry:
 * `details.dispatched` is `no` when no touch was sent, and `unknown` when the app may have acted.
 *
 * An abort during the contact cancels the touch. The promise rejects once the helper has ended, not at once.
 */
export async function sendSimulatorContact(contact: SimulatorContact): Promise<void> {
  await sendPlan(contact, contactPlan(contact), contact.points.at(-1)!.ms);
}

export async function sendSimulatorEdit(
  target: InputTarget & Required<Pick<InputTarget, 'beforeDispatch'>>,
  plan: TextPlan,
): Promise<void> {
  if (!validTarget(target))
    throw notSent(new AppError('INVALID_ARGS', 'Native typing requires a simulator and process.'));
  const secure = 'fill' in plan && plan.fill.secure;
  // Secure and paced edits confirm every character on the guest.
  const durationMs =
    'text' in plan && (secure || plan.delayMs) ? plan.text.length * (1000 + plan.delayMs) : 0;
  await sendPlan(
    target,
    JSON.stringify({ ...plan, expectedPid: target.expectedPid }),
    durationMs,
    'text' in plan ? 'complete' : 'sent',
    { secure },
  );
}

async function sendPlan(
  contact: SupervisorTarget,
  plan: string,
  durationMs: number,
  expected: Delivery = 'complete',
  edit?: { secure: boolean },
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
    const preparation =
      contact.runtimeLifetime && warming.get(contact.runtimeLifetime, contact.address);
    if (preparation) await untilAborted(preparation, signal);
  } catch (error) {
    throw error instanceof AppError ? notSent(error) : error;
  }
  const report = await runHelper(contact, { binary, toolchain, plan, durationMs, field: !!edit });
  if (signal?.aborted) throw failureOf(report, canceled({ delivery: report.delivery }));
  if (report.ok && report.delivery === expected) return report;
  throw deliveryError(report, edit?.secure ?? false);
}

function deliveryError(report: Report, secure: boolean): AppError {
  if (secure && report.delivery === 'none' && report.reason === INPUT_REASONS.ambiguousClear.reason)
    return notSent(
      new AppError(
        'COMMAND_FAILED',
        'Cannot distinguish an empty field from text matching its placeholder.',
        {
          reason: INPUT_REASONS.ambiguousClear.reason,
          retriable: false,
          delivery: 'none',
        },
      ),
    );
  const message = secure ? 'Secure text input failed.' : report.message;
  return failureOf(
    report,
    new AppError('COMMAND_FAILED', message ?? 'the simulator input failed', {
      reason: secure
        ? INPUT_REASONS.secure.reason
        : (report.reason ?? INPUT_REASONS.noReport.reason),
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

function validControlledTravel({ settledScroll, viewport, points }: SimulatorContact): boolean {
  if (!settledScroll) return true;
  const [start, end] = points;
  return !!(
    viewport &&
    points.length === 2 &&
    start &&
    end &&
    !start.additional?.length &&
    end.ms >= 16 &&
    end.ms <= MAX_CONTACT_DURATION_MS &&
    (start.x !== end.x || start.y !== end.y)
  );
}

export async function requestSimulatorAlert(
  target: SupervisorTarget,
  app: string,
  choice?: import('./alerts.ts').AlertChoice,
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
    }),
    50,
  );
}

function contactPlan(contact: SimulatorContact): string {
  const { expectedPid, points } = contact;
  const first = points[0];
  const last = points.at(-1);
  const extra = first?.additional?.length ?? 0;
  const isValid =
    validTarget(contact) &&
    extra < GESTURE_MAX_CONTACTS &&
    points.length <= MAX_POINTS &&
    first?.ms === 0 &&
    last !== undefined &&
    validControlledTravel(contact) &&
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
    );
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
    rotation: contact.rotation,
    settled: contact.settledScroll || undefined,
    viewport: contact.viewport && [contact.viewport.width, contact.viewport.height],
    points: points.map(({ x, y, ms, additional }) => {
      const row = [ms, x, y];
      if (additional) for (const p of additional) row.push(p.x, p.y);
      return row;
    }),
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
  field?: boolean;
  binary: string;
  toolchain: DisplayToolchain;
  plan: string;
  durationMs: number;
}>;
type Supervisor = ReturnType<typeof launchSupervisor>;

// A parked process holds no pending command. Each new plan needs fresh display,
// foreground and delivery checks.
function bySimulator<T>() {
  const runtimes = new WeakMap<AbortSignal, Map<string, T>>();
  const key = ({ simulatorSetPath, udid }: SimulatorAddress) =>
    JSON.stringify([simulatorSetPath, udid]);
  return {
    get: (scope: AbortSignal, address: SimulatorAddress) => runtimes.get(scope)?.get(key(address)),
    set(scope: AbortSignal, address: SimulatorAddress, value: T) {
      let entries = runtimes.get(scope);
      if (!entries) {
        entries = new Map();
        runtimes.set(scope, entries);
      }
      entries.set(key(address), value);
    },
    delete: (scope: AbortSignal, address: SimulatorAddress) =>
      runtimes.get(scope)?.delete(key(address)),
  };
}

const idle = bySimulator<Supervisor>();
const warming = bySimulator<Promise<void>>();
const IDLE_MS = 2500;

const PREPARE = '{"prepare":true}';
type SupervisorTarget = Omit<InputTarget, 'expectedPid'> & { expectedPid?: number };

// Prepare only the sender. No app, coordinates or input are known until the first real plan.
export async function prewarmSimulatorInput(
  address: SimulatorAddress,
  runtimeLifetime: AbortSignal,
) {
  if (runtimeLifetime.aborted || hasScopedAppleToolProvider() || idle.get(runtimeLifetime, address))
    return;
  const pending = warming.get(runtimeLifetime, address);
  if (pending) return pending;
  const ready = prepareSender(address, runtimeLifetime).finally(() =>
    warming.delete(runtimeLifetime, address),
  );
  warming.set(runtimeLifetime, address, ready);
  return ready;
}

async function prepareSender(address: SimulatorAddress, runtimeLifetime: AbortSignal) {
  const { toolchain, binary } = await resolveSimulatorInput(runtimeLifetime);
  if (runtimeLifetime.aborted || idle.get(runtimeLifetime, address)) return;
  await runHelper(
    { address, runtimeLifetime },
    { binary, toolchain, plan: PREPARE, durationMs: 0 },
  );
}

function launchSupervisor(contact: SupervisorTarget, helper: Helper) {
  const { address, runtimeLifetime: scope } = contact;
  const lifetime = new AbortController();
  const { child, wait } = runCmdBackground(
    'xcrun',
    buildSimctlArgsForAddress(address, ['spawn', address.udid, helper.binary]),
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
    if (scope && idle.get(scope, address) === supervisor) idle.delete(scope, address);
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
      if (!scope || scope.aborted || exited || killTimer || idle.get(scope, address)) return stop();
      idle.set(scope, address, supervisor);
      idleTimer = setTimeout(stop, IDLE_MS);
      scope.addEventListener('abort', retire, { once: true });
    },
  };
  return supervisor;
}

function takeSupervisor(contact: SupervisorTarget, helper: Helper) {
  const scope = contact.runtimeLifetime;
  const previous = scope && idle.get(scope, contact.address);
  previous?.detach();
  let supervisor = previous;
  if (
    !supervisor ||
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
    (report.delivery === 'complete' || report.delivery === 'none' || report.delivery === 'sent') &&
    !scope.aborted &&
    !signal?.aborted
  );
}
async function verifyBeforeDispatch(
  check: (signal: AbortSignal) => Promise<void>,
  signal?: AbortSignal,
  scope?: AbortSignal,
) {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), 100);
  const checkSignal = AbortSignal.any([
    deadline.signal,
    ...(signal ? [signal] : []),
    ...(scope ? [scope] : []),
  ]);
  try {
    checkSignal.throwIfAborted();
    await untilAborted(check(checkSignal), checkSignal);
  } catch (error) {
    if (signal?.aborted || scope?.aborted) throw notSent(canceled());
    if (deadline.signal.aborted)
      throw notSent(
        new AppError('COMMAND_FAILED', 'The receiver check expired before dispatch.', {
          reason: INPUT_REASONS.expired.reason,
          delivery: 'none',
          retriable: false,
        }),
      );
    throw error;
  } finally {
    clearTimeout(timer);
  }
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
      child.stdin?.write(
        helper.field ? '{"prepare":true,"field":true}\n' : '{"prepare":true,"receiver":true}\n',
      );
      await supervisor.waitForReply(line);
      const ack = readReport(output);
      if (!ack.ok || ack.delivery !== 'none') {
        stop();
        return { ok: false, delivery: 'none', reason: 'sender-not-ready' };
      }
      output = '';
      line = Promise.withResolvers<void>();
      await verifyBeforeDispatch(contact.beforeDispatch, signal, scope);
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
