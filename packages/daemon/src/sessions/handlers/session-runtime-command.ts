import { localhostUrlPort } from '@agent-device/contracts/command';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import type { DaemonPlatformServices } from '../../core/platform-services.ts';
import type { DaemonRequest } from '../../core/daemon-request.ts';
import { publicPlatformString } from '@agent-device/kernel/device';
import { clearRuntimeHintsRuntimeUse } from '@agent-device/contracts/application-lifecycle-runtime-plan';
import { SessionStore, type StoredRuntimeHints } from '../../core/session-store.ts';
import type { SessionRef, SessionRuntimeHints } from '../../core/session-state.ts';
import { expireRefFrame } from '../../core/ref-frame.ts';
import { admitRuntimeUse } from '../../core/runtime-admission.ts';
import {
  buildRuntimeHints,
  countConfiguredRuntimeHints,
  mergeRuntimeHints,
  requiresRuntimeHintsClear,
  runtimeHintsClearInput,
  toRuntimePlatform,
} from '../session-runtime.ts';
import type {
  BindDeviceRuntime,
  InspectDeviceRuntimeFacts,
} from '../../core/request-runtime-binding.ts';
import { handlePortReverseCommand } from './session-runtime-port-reverse.ts';
import { contextFromFlags } from '../../core/context.ts';
import { resolveBoundGestureViewportRuntime } from '../../core/gesture-runtime.ts';
import { errorResponse } from '@agent-device/kernel/contracts';

type RuntimeAction = 'set' | 'show' | 'clear';
type RuntimeCommandDevice = NonNullable<ReturnType<SessionStore['get']>>['device'];

type RuntimeCommandAdmission = Readonly<{
  device: RuntimeCommandDevice;
  inspectFacts?: InspectDeviceRuntimeFacts;
  platformServices: DaemonPlatformServices;
  bindDevice?: BindDeviceRuntime;
}>;

// `runtime set` and `show` are daemon session policy; this is the sole facts admission and
// implementation binding for the one native effect, clearing applied runtime hints.
async function admitClearRuntime(params: RuntimeCommandAdmission) {
  return await admitRuntimeUse({
    ...params,
    command: 'runtime clear',
    use: clearRuntimeHintsRuntimeUse,
  });
}

export async function handleRuntimeCommand(params: {
  req: DaemonRequest;
  sessionName: string;
  logPath: string;
  sessionStore: SessionStore;
  inspectFacts?: InspectDeviceRuntimeFacts;
  platformServices: DaemonPlatformServices;
  bindDevice?: BindDeviceRuntime;
}): Promise<DaemonResponse> {
  const { req, sessionName, sessionStore } = params;
  const action = (req.positionals?.[0] ?? 'show').toLowerCase();
  if (action === 'port-reverse') {
    return await handlePortReverseCommand({
      req,
      session: sessionStore.get(sessionName),
      env: sessionStore.host.env,
      inspectFacts: params.inspectFacts,
      platformServices: params.platformServices,
      bindDevice: params.bindDevice,
    });
  }
  if (action === 'gesture-viewport') {
    return await readGestureViewport({ ...params, session: sessionStore.get(sessionName) });
  }
  if (!isRuntimeAction(action)) {
    return errorResponse(
      'INVALID_ARGS',
      'runtime requires set, show, clear, port-reverse, or gesture-viewport',
    );
  }
  const ref = sessionStore.lookup(sessionName);
  const session = ref?.session;
  const stored = sessionStore.getRuntimeHints(sessionName);
  if (action === 'clear') {
    return await clearRuntimeCommand({
      sessionName,
      sessionStore,
      ref,
      stored,
      inspectFacts: params.inspectFacts,
      platformServices: params.platformServices,
      bindDevice: params.bindDevice,
    });
  }
  if (action === 'show') {
    return showRuntimeCommand(sessionName, stored?.hints);
  }

  return setRuntimeCommand({ req, sessionName, sessionStore, session, stored });
}

async function readGestureViewport(params: {
  req: DaemonRequest;
  logPath: string;
  session: ReturnType<SessionStore['get']>;
  inspectFacts?: InspectDeviceRuntimeFacts;
  platformServices: DaemonPlatformServices;
  bindDevice?: BindDeviceRuntime;
}): Promise<DaemonResponse> {
  if (!params.session) {
    return errorResponse('SESSION_NOT_FOUND', 'No active session. Run open first.');
  }
  const runtime = await resolveBoundGestureViewportRuntime({
    device: params.session.device,
    inspectFacts: params.inspectFacts,
    platformServices: params.platformServices,
    bindDevice: params.bindDevice,
  });
  if (!runtime.ok) return runtime.response;
  const context = contextFromFlags(
    params.logPath,
    params.req.flags,
    params.session.appBundleId,
    params.session.trace?.outPath,
    params.req.meta?.requestId,
    params.req.meta,
  );
  const viewport = await runtime.read(context);
  return { ok: true, data: { viewport } };
}

function isRuntimeAction(action: string): action is RuntimeAction {
  return action === 'set' || action === 'show' || action === 'clear';
}

async function clearRuntimeCommand(params: {
  sessionName: string;
  sessionStore: SessionStore;
  ref: SessionRef | undefined;
  stored: StoredRuntimeHints | undefined;
  inspectFacts?: InspectDeviceRuntimeFacts;
  platformServices: DaemonPlatformServices;
  bindDevice?: BindDeviceRuntime;
}): Promise<DaemonResponse> {
  const { sessionName, sessionStore, ref, stored, inspectFacts, bindDevice, platformServices } =
    params;
  const session = ref ? sessionStore.requireCurrent(ref) : undefined;
  if (session && requiresRuntimeHintsClear(runtimeHintsClearInput(stored, session.appBundleId))) {
    const admission = await admitClearRuntime({
      device: session.device,
      inspectFacts,
      bindDevice,
      platformServices,
    });
    if (admission.type === 'response') return admission.response;
    // Native hint removal can change the app's reachable surface. Expire the existing frame at
    // the mutation boundary, after admission and immediately before the bound package effect.
    const currentSession = sessionStore.requireCurrent(ref!);
    expireRefFrame(currentSession);
    await admission.runtime.operations.clearRuntimeHints(
      runtimeHintsClearInput(stored, currentSession.appBundleId),
    );
  }
  const cleared = ref ? sessionStore.clearRuntimeHints(ref) : Boolean(stored);
  if (!ref) sessionStore.setRuntimeHints(sessionName, undefined);
  return { ok: true, data: { session: sessionName, cleared } };
}

function showRuntimeCommand(
  sessionName: string,
  current: SessionRuntimeHints | undefined,
): DaemonResponse {
  return {
    ok: true,
    data: {
      session: sessionName,
      configured: Boolean(current),
      runtime: current,
    },
  };
}

function sessionLeafPlatform(
  session: ReturnType<SessionStore['get']>,
): ReturnType<typeof publicPlatformString> | undefined {
  return session ? publicPlatformString(session.device) : undefined;
}

function mergedMetroIntent(stored: StoredRuntimeHints | undefined, next: SessionRuntimeHints) {
  if (stored?.metroReverse !== false) return undefined;
  const { metroHost, metroPort, bundleUrl, launchUrl } = stored.hints;
  return metroHost === next.metroHost &&
    metroPort === next.metroPort &&
    bundleUrl === next.bundleUrl &&
    (launchUrl === next.launchUrl ||
      (metroPort !== undefined &&
        localhostUrlPort(next.launchUrl) === metroPort &&
        localhostUrlPort(launchUrl) === metroPort))
    ? false
    : undefined;
}

function setRuntimeCommand(params: {
  req: DaemonRequest;
  sessionName: string;
  sessionStore: SessionStore;
  session: ReturnType<SessionStore['get']>;
  stored: StoredRuntimeHints | undefined;
}): DaemonResponse {
  const { req, sessionName, sessionStore, session, stored } = params;
  const current = stored?.hints;
  // approach (b): resolve the session's PUBLIC leaf platform (ios/macos), never the
  // internal `apple`, so the legacy `--platform ios` selector still matches.
  const sessionLeaf = sessionLeafPlatform(session);
  const platform = toRuntimePlatform(req.flags?.platform ?? current?.platform ?? sessionLeaf);
  if (!platform) {
    return errorResponse(
      'INVALID_ARGS',
      'runtime set only supports iOS, Android, and HarmonyOS sessions. Pass --platform ios|android|harmonyos or open a supported session first.',
    );
  }
  if (sessionLeaf !== undefined && sessionLeaf !== platform) {
    return errorResponse(
      'INVALID_ARGS',
      `runtime set targets ${platform}, but session "${sessionName}" is already bound to ${sessionLeaf}.`,
    );
  }
  const nextRuntime = mergeRuntimeHints(current, buildRuntimeHints(req.flags, platform));
  if (countConfiguredRuntimeHints(nextRuntime) === 0) {
    return errorResponse(
      'INVALID_ARGS',
      'runtime set requires at least one hint such as --metro-host, --metro-port, --bundle-url, or --launch-url.',
    );
  }
  sessionStore.setRuntimeHints(
    sessionName,
    nextRuntime,
    stored?.appId,
    mergedMetroIntent(stored, nextRuntime),
  );
  return {
    ok: true,
    data: {
      session: sessionName,
      configured: true,
      runtime: nextRuntime,
    },
  };
}
