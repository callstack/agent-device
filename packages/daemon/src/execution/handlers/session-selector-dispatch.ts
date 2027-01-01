import type { PlatformRequestScope } from '@agent-device/contracts/platform-runtime-host';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type { DaemonPlatformServices } from '../../core/platform-services.ts';
import { resolve } from 'node:path';
import { allowsHostDevice } from '../../core/daemon-policy.ts';
import { admitRuntimeUse } from '../../core/runtime-admission.ts';
import { microphoneRuntimeUse } from '@agent-device/contracts/platform-runtime-operations';
import { successText } from '@agent-device/kernel/success-text';
import { PUBLIC_COMMANDS } from '@agent-device/command-registry/catalog';
import type { ReasonTable } from '@agent-device/kernel/errors';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { DaemonRequest } from '../../core/daemon-request.ts';
import { createPlatformRequestScope } from '../../core/platform-request-scope.ts';
import type { SessionRef, SessionState } from '../../core/session-state.ts';
import type { SessionStore } from '../../core/session-store.ts';
import { contextFromFlags, requestCwd } from '../../core/context.ts';
import {
  requireSessionOrExplicitSelector,
  resolveCommandDevice,
} from '../../resources/session-device-resolution.ts';
import { recordSessionAction } from '../../core/session-action-recorder.ts';
import { resolveBoundAppEventRuntime } from '../app-event-runtime.ts';
import { resolveBoundKeyboardRuntime } from '../keyboard-runtime.ts';
import { resolveRefFrameEffect } from '../../core/daemon-command-registry.ts';
import { expireRefFrame } from '../../core/ref-frame.ts';
import type {
  BindDeviceRuntime,
  InspectDeviceRuntimeFacts,
} from '../../core/request-runtime-binding.ts';
import type { DaemonCommandContext } from '../../core/context.ts';
import { sessionAppRequiredDetails } from '@agent-device/kernel/errors';
import { errorResponse } from '@agent-device/kernel/contracts';

/**
 * What `runSessionOrSelectorDispatch`'s `prepare` thunk reports: either the early-exit response an
 * admission refusal produces (nothing mutated yet, so the frame stays untouched), or the
 * invocation to run once the ref frame is expired. Splitting admission/preparation from invocation
 * lets the frame expire immediately before the mutating call (ADR 0014) regardless of whether that
 * call later succeeds, rejects, or times out — there is no success-only rollback.
 */
type SessionCommandPrepareOutcome =
  | Readonly<{ ok: false; response: DaemonResponse }>
  | Readonly<{ ok: true; execute: () => Promise<Record<string, unknown> | void> }>;

/**
 * The one orchestration every session/selector-route leaf shares: guard, resolve the device,
 * admit-then-prepare via the caller's own strategy, expire the ref frame if the command mutates
 * (immediately before the prepared invocation runs, never after), apply the optional session
 * patch and record the action. `prepare` owns each leaf's admission and binding; the shared
 * orchestration lives here once. Every leaf on this route now
 * supplies a bind-and-execute thunk — R57 retired the last capability-gate-then-`dispatchCommand`
 * one with `trigger-app-event`.
 */
// fallow-ignore-next-line complexity
async function runSessionOrSelectorDispatch(params: {
  req: DaemonRequest;
  sessionName: string;
  sessionStore: SessionStore;
  command: string;
  positionals: string[];
  recordPositionals?: string[];
  updateSession?: (ref: SessionRef, result: Record<string, unknown> | void) => Promise<void> | void;
  guardSession?: (session: SessionState | undefined) => DaemonResponse | undefined;
  prepare: (
    device: DeviceInfo,
    ref: SessionRef | undefined,
    admittedSession: SessionState | undefined,
  ) => Promise<SessionCommandPrepareOutcome>;
  platformServices: DaemonPlatformServices;
}): Promise<DaemonResponse> {
  const {
    req,
    sessionName,
    sessionStore,
    command,
    positionals,
    recordPositionals,
    updateSession,
    prepare,
  } = params;
  const ref = sessionStore.lookup(sessionName);
  const session = ref?.session;
  const flags = req.flags ?? {};
  const guard =
    params.guardSession?.(session) ?? requireSessionOrExplicitSelector(command, session, flags);
  if (guard) return guard;

  const device = await resolveCommandDevice({
    session,
    req,
    env: sessionStore.host.env,
    platformServices: params.platformServices,
  });
  const admittedSession = ref ? sessionStore.requireCurrent(ref) : undefined;
  const prepared = await prepare(device, ref, admittedSession);
  if (!prepared.ok) return prepared.response;

  // ADR 0014 side-effect seam for session/selector-route leaves (keyboard
  // dismiss/enter/return, push, trigger-app-event). Expire the frame immediately before the
  // mutating invocation runs — not after it resolves — when the classification says this
  // request mutates; keyboard status/get resolve to `preserve` and leave the frame untouched.
  const current = ref ? sessionStore.requireCurrent(ref) : undefined;
  if (current && resolveRefFrameEffect(req) === 'may-invalidate') {
    expireRefFrame(current);
  }

  const result = await prepared.execute();

  if (ref) {
    if (updateSession) await updateSession(ref, result);
    recordSessionAction(sessionStore, ref, req, command, result ?? {}, {
      positionals: recordPositionals ?? positionals,
    });
  }
  return { ok: true, data: result ?? {} };
}

const KEYBOARD_SESSION_REASONS = {
  // The session does not identify an app to receive the key.
  pressRequiresApp: { reason: 'keyboard_press_app_session_required' },
} as const satisfies ReasonTable<'keyboard'>;

/**
 * A dismiss/enter/return sent with no session and no explicit iOS selector would target whatever
 * app happens to be foreground on a later-resolved device, silently. Refuse it up front rather
 * than let admission and binding run against a target the caller never named.
 */
function requireForegroundIosKeyboardSession(
  session: SessionState | undefined,
  keyboardAction: string | undefined,
  flags: DaemonRequest['flags'],
): DaemonResponse | undefined {
  if (keyboardAction === 'press' && !session?.appBundleId?.trim()) {
    return errorResponse(
      'SESSION_NOT_FOUND',
      'keyboard press requires an app session. Run open <app> first.',
      { reason: KEYBOARD_SESSION_REASONS.pressRequiresApp.reason, dispatched: 'no' },
    );
  }
  const needsForegroundIosApp =
    keyboardAction === 'dismiss' || keyboardAction === 'enter' || keyboardAction === 'return';
  if (session || !needsForegroundIosApp || flags?.platform !== 'ios') return undefined;
  return errorResponse(
    'SESSION_NOT_FOUND',
    'iOS keyboard action requires an active session so the target app stays foregrounded. Run open first.',
  );
}

/** The params every migrated session-route handler takes; identical across the leaves. */
type SessionRouteHandlerParams = Readonly<{
  host: HostEnvironment;
  req: DaemonRequest;
  sessionName: string;
  logPath: string;
  sessionStore: SessionStore;
  inspectFacts?: InspectDeviceRuntimeFacts;
  platformServices: DaemonPlatformServices;
  bindDevice?: BindDeviceRuntime;
}>;

type SessionRouteRuntimeResolver = (
  params: Readonly<{
    host: HostEnvironment;
    device: DeviceInfo;
    positionals: string[];
    readinessScope: PlatformRequestScope;
    hasLocalAppSession: boolean;
    inspectFacts?: InspectDeviceRuntimeFacts;
    platformServices: DaemonPlatformServices;
    bindDevice?: BindDeviceRuntime;
  }>,
) => Promise<
  | Readonly<{ ok: false; response: DaemonResponse }>
  | Readonly<{
      ok: true;
      execute: (context: DaemonCommandContext) => Promise<Record<string, unknown> | void>;
    }>
>;

/**
 * The whole shape a migrated session-route leaf needs: admit and bind through the caller's own
 * resolver, then hand `runSessionOrSelectorDispatch` the bound runtime's `execute` to invoke after
 * expiring the frame. Only the resolver, the command name and the optional post-execution session patch
 * differ per leaf, so one entry point here is what keeps `keyboard` and `trigger-app-event` from
 * drifting into two copies of the same wiring.
 */
async function runBoundSessionRoute(
  params: SessionRouteHandlerParams &
    Readonly<{
      command: string;
      /**
       * Written as a call at each leaf rather than passed by reference: the resolver call site is
       * this command's own single-bind evidence (ADR 0019 §9), and the cutover gate reads it
       * lexically. A bare reference would dedupe the wiring and delete the proof with it.
       */
      resolveRuntime: SessionRouteRuntimeResolver;
      guardSession?: Parameters<typeof runSessionOrSelectorDispatch>[0]['guardSession'];
      updateSession?: Parameters<typeof runSessionOrSelectorDispatch>[0]['updateSession'];
    }>,
): Promise<DaemonResponse> {
  const { req, sessionName, logPath, sessionStore, inspectFacts, bindDevice, platformServices } =
    params;
  const positionals = req.positionals ?? [];
  return await runSessionOrSelectorDispatch({
    req,
    sessionName,
    sessionStore,
    command: params.command,
    positionals,
    platformServices,
    ...(params.guardSession ? { guardSession: params.guardSession } : {}),
    ...(params.updateSession ? { updateSession: params.updateSession } : {}),
    prepare: async (device, ref, admittedSession) => {
      const bound = await params.resolveRuntime({
        host: params.host,
        device,
        positionals,
        readinessScope: createPlatformRequestScope(req),
        hasLocalAppSession: Boolean(admittedSession?.appBundleId && !admittedSession.lease),
        inspectFacts,
        bindDevice,
        platformServices,
      });
      if (!bound.ok) return { ok: false, response: bound.response };
      const session = ref ? sessionStore.requireCurrent(ref) : undefined;
      const dispatchContext = {
        ...contextFromFlags(logPath, req.flags, session?.appBundleId, session?.trace?.outPath),
        surface: session?.surface,
      };
      return { ok: true, execute: () => bound.execute(dispatchContext) };
    },
  });
}

export async function handleVoiceOverCommand(
  params: SessionRouteHandlerParams,
): Promise<DaemonResponse> {
  const missingSession = () =>
    errorResponse('SESSION_NOT_FOUND', 'VoiceOver needs an open app session.', undefined, {
      hint: 'Run open <app> first. Use the same session name for VoiceOver.',
    });
  return runSessionOrSelectorDispatch({
    ...params,
    positionals: params.req.positionals ?? [],
    command: PUBLIC_COMMANDS.voiceover,
    guardSession: (session) => {
      if (!session) return missingSession();
      if (session.appBundleId) return undefined;
      return errorResponse(
        'INVALID_ARGS',
        'VoiceOver requires an app bound to this session. Run open with an app id.',
        sessionAppRequiredDetails(),
      );
    },
    prepare: async (device, _ref, session) => {
      if (!session) return { ok: false, response: missingSession() };
      const { prepareVoiceOver } = await import('../voiceover-runtime.ts');
      return prepareVoiceOver({ ...params, device, session });
    },
  });
}

export async function handleKeyboardCommand(
  params: SessionRouteHandlerParams,
): Promise<DaemonResponse> {
  const foregroundGuard = requireForegroundIosKeyboardSession(
    params.sessionStore.get(params.sessionName),
    params.req.positionals?.[0]?.trim().toLowerCase(),
    params.req.flags ?? {},
  );
  if (foregroundGuard) return foregroundGuard;
  return await runBoundSessionRoute({
    ...params,
    command: PUBLIC_COMMANDS.keyboard,
    resolveRuntime: (runtimeParams) =>
      resolveBoundKeyboardRuntime({ ...runtimeParams, modifiers: params.req.flags?.modifiers }),
  });
}
export async function handleAppEventCommand(
  params: SessionRouteHandlerParams,
): Promise<DaemonResponse> {
  return await runBoundSessionRoute({
    ...params,
    command: PUBLIC_COMMANDS.triggerAppEvent,
    resolveRuntime: (runtimeParams) => resolveBoundAppEventRuntime(runtimeParams),
    updateSession: async (ref, result) => {
      const eventUrl = typeof result?.eventUrl === 'string' ? result.eventUrl : undefined;
      if (!eventUrl) return;
      const session = params.sessionStore.requireCurrent(ref);
      const appBundleId = await params.platformServices.resolveSessionAppBundleIdForTarget(
        session.device,
        eventUrl,
        session.appBundleId,
      );
      if (appBundleId !== undefined) params.sessionStore.update(ref, { appBundleId });
    },
  });
}

export async function handleVoiceCommand(
  params: SessionRouteHandlerParams,
): Promise<DaemonResponse> {
  const command = PUBLIC_COMMANDS.mic;
  return await runBoundSessionRoute({
    ...params,
    command,
    guardSession: (session) => {
      if (!session)
        return errorResponse('SESSION_NOT_FOUND', 'Run open <app> --voice in this session first.');
      if (!session.appBundleId)
        return errorResponse(
          'INVALID_ARGS',
          'Microphone input requires an app opened with --voice.',
          sessionAppRequiredDetails(),
        );
      return undefined;
    },
    resolveRuntime: async ({ positionals, ...bindings }) => {
      const [action, path] = positionals;
      if (action !== 'play' || positionals.length !== 2 || !path?.trim() || path.includes('\0'))
        return { ok: false, response: errorResponse('INVALID_ARGS', 'Use mic play <file>.') };
      if (!allowsHostDevice(params.req))
        return {
          ok: false,
          response: errorResponse(
            'UNSUPPORTED_OPERATION',
            'Use mic play with a local, unleased session.',
          ),
        };
      const admission = await admitRuntimeUse({ ...bindings, command, use: microphoneRuntimeUse });
      if (admission.type === 'response') return { ok: false, response: admission.response };
      return {
        ok: true,
        execute: async (context) => {
          await admission.runtime.operations.injectMicrophone({
            path: resolve(requestCwd(params.req, params.sessionStore.host), path),
            appBundleId: context.appBundleId,
          });
          return successText('Finished microphone playback.');
        },
      };
    },
  });
}
