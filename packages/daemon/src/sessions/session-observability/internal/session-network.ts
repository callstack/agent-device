import fs from 'node:fs';
import {
  readSessionNetworkCapture,
  REACT_NATIVE_NETWORK_BACKEND,
} from '@agent-device/capture-kit/session-network-capture';
import {
  resolveSessionNetworkCaptureDataPath,
  resolveSessionNetworkCapturePath,
} from '@agent-device/daemon-contracts/session-artifact-paths';
import type { DaemonPlatformServices } from '../../../core/platform-services.ts';
import type { NetworkDumpResult } from '@agent-device/contracts/network-runtime';
import {
  networkAdmissionUse,
  resolveNetworkRuntimePlan,
} from '@agent-device/contracts/network-runtime-plan';
import {
  type DaemonFailureResponse,
  NETWORK_DUMP_DEFAULT_LIMIT,
  NETWORK_DUMP_MAX_LIMIT,
  NETWORK_INCLUDE_MODES,
  type NetworkIncludeMode,
  errorResponse,
  type DaemonResponse,
} from '@agent-device/kernel/contracts';
import { AppError, normalizeError } from '@agent-device/kernel/errors';
import {
  RUNTIME_GATEWAY_REASONS,
  unsupportedOperationResponse,
} from '../../../core/runtime-admission.ts';
import type { BindDeviceRuntime } from '../../../core/request-runtime-binding.ts';
import type { SessionStore } from '../../../core/session-store.ts';
import type { DaemonRequest } from '../../../core/daemon-request.ts';

const NETWORK_ACTIONS = ['dump', 'log'] as const;
const NETWORK_ACTIONS_MESSAGE = `network requires ${NETWORK_ACTIONS.join(' or ')}`;
const NETWORK_INCLUDE_MESSAGE = `network include mode must be one of: ${NETWORK_INCLUDE_MODES.join(', ')}`;
const NETWORK_MAX_PAYLOAD_CHARS = 2048;
const NETWORK_MAX_SCAN_LINES = 4000;

export type NetworkHandlerParams = Readonly<{
  req: DaemonRequest;
  sessionName: string;
  sessionStore: SessionStore;
  bindDevice?: BindDeviceRuntime;
  platformServices: DaemonPlatformServices;
}>;

type NetworkRequest = Readonly<{
  action: (typeof NETWORK_ACTIONS)[number];
  include: NetworkIncludeMode;
  maxEntries: number;
}>;

export async function handleNetworkCommand(params: NetworkHandlerParams): Promise<DaemonResponse> {
  const session = params.sessionStore.get(params.sessionName);
  if (!session) {
    return errorResponse('SESSION_NOT_FOUND', 'network requires an active session');
  }

  try {
    const bindDevice = requireNetworkBindDevice(params.bindDevice);
    const admission = await bindDevice(session.device, networkAdmissionUse);
    const networkFact = admission.facts.networkDump;
    if (!networkFact.available) return unsupportedOperationResponse('network', networkFact);

    const request = resolveNetworkRequest(params.req);
    if (!request.ok) return request;
    const capture = readSessionNetworkCapture(
      readCaptureFiles(params.sessionStore.resolveSessionDir(params.sessionName)),
      { limit: request.maxEntries, include: request.include, appId: session.appBundleId },
    );
    if (capture.kind === 'dump') {
      return networkDumpResponse(
        {
          source: 'provider',
          backend: REACT_NATIVE_NETWORK_BACKEND,
          entries: capture.entries,
          notes: capture.notes,
        },
        request,
        true,
        'active',
      );
    }
    const response = await dumpAppLogTraffic(params, bindDevice, session, request);
    return capture.kind === 'fallback' ? withNote(response, capture.note) : response;
  } catch (error) {
    return { ok: false, error: normalizeError(error) };
  }
}

/** The capture a client-host worker publishes beside the session; absent for most sessions. */
function readCaptureFiles(sessionDir: string): { control?: string; data?: string } {
  const control = readOptionalFile(resolveSessionNetworkCapturePath(sessionDir));
  if (control === undefined) return {};
  return { control, data: readOptionalFile(resolveSessionNetworkCaptureDataPath(sessionDir)) };
}

function readOptionalFile(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

function withNote(response: DaemonResponse, note: string): DaemonResponse {
  if (!response.ok) return response;
  const notes = Array.isArray(response.data?.notes) ? response.data.notes : [];
  return { ...response, data: { ...response.data, notes: [...notes, note] } };
}

async function dumpAppLogTraffic(
  params: NetworkHandlerParams,
  bindDevice: BindDeviceRuntime,
  session: NonNullable<ReturnType<SessionStore['get']>>,
  request: NetworkRequest,
): Promise<DaemonResponse> {
  const plan = resolveNetworkRuntimePlan({
    action: request.action,
    include: request.include,
  });
  const runtime = await bindDevice(session.device, plan.use);
  const appLog = session.appLog?.handle.inspect();
  const result = await runtime.operations.networkDump({
    sessionId: params.sessionName,
    appBundleId: session.appBundleId,
    ...(appLog ? { appLogSnapshot: { state: appLog.state, startedAt: appLog.startedAt } } : {}),
    maxEntries: request.maxEntries,
    include: plan.include,
    maxPayloadChars: NETWORK_MAX_PAYLOAD_CHARS,
    maxScanLines: NETWORK_MAX_SCAN_LINES,
  });
  return networkDumpResponse(result, request, Boolean(session.appLog), appLog?.state);
}

function requireNetworkBindDevice(bindDevice: BindDeviceRuntime | undefined): BindDeviceRuntime {
  if (bindDevice) return bindDevice;
  throw new AppError('COMMAND_FAILED', 'Device runtime gateway is not configured', {
    reason: RUNTIME_GATEWAY_REASONS.missing.reason,
  });
}

function resolveNetworkRequest(
  req: DaemonRequest,
): (NetworkRequest & Readonly<{ ok: true }>) | DaemonFailureResponse {
  const action = resolveNetworkAction(req);
  if (!action.ok) return action;
  const maxEntries = resolveNetworkLimit(req);
  if (!maxEntries.ok) return maxEntries;
  const include = resolveNetworkIncludeMode(req);
  if (!include.ok) return include;
  return {
    ok: true,
    action: action.action,
    include: include.include,
    maxEntries: maxEntries.maxEntries,
  };
}

function resolveNetworkAction(
  req: DaemonRequest,
): { ok: true; action: (typeof NETWORK_ACTIONS)[number] } | DaemonFailureResponse {
  const action = (req.positionals?.[0] ?? 'dump').toLowerCase();
  if (!NETWORK_ACTIONS.includes(action as (typeof NETWORK_ACTIONS)[number])) {
    return errorResponse('INVALID_ARGS', NETWORK_ACTIONS_MESSAGE);
  }
  return { ok: true, action: action as (typeof NETWORK_ACTIONS)[number] };
}

function resolveNetworkLimit(
  req: DaemonRequest,
): { ok: true; maxEntries: number } | DaemonFailureResponse {
  const maxEntries = req.positionals?.[1]
    ? Number.parseInt(req.positionals[1], 10)
    : NETWORK_DUMP_DEFAULT_LIMIT;
  if (!Number.isInteger(maxEntries) || maxEntries < 1 || maxEntries > NETWORK_DUMP_MAX_LIMIT) {
    return errorResponse(
      'INVALID_ARGS',
      `network dump limit must be an integer in range 1..${NETWORK_DUMP_MAX_LIMIT}`,
    );
  }
  return { ok: true, maxEntries };
}

function resolveNetworkIncludeMode(
  req: DaemonRequest,
): { ok: true; include: NetworkIncludeMode } | DaemonFailureResponse {
  const positionalInclude = req.positionals?.[2]?.toLowerCase();
  const flagInclude = req.flags?.networkInclude;
  if (positionalInclude && flagInclude && positionalInclude !== flagInclude) {
    return errorResponse(
      'INVALID_ARGS',
      'network include mode was provided both positionally and via --include with different values',
    );
  }
  const requestedInclude = (flagInclude ?? positionalInclude ?? 'summary').toLowerCase();
  if (!NETWORK_INCLUDE_MODES.includes(requestedInclude as NetworkIncludeMode)) {
    return errorResponse('INVALID_ARGS', NETWORK_INCLUDE_MESSAGE);
  }
  return { ok: true, include: requestedInclude as NetworkIncludeMode };
}

function networkDumpResponse(
  result: NetworkDumpResult,
  request: Pick<NetworkRequest, 'include' | 'maxEntries'>,
  active: boolean,
  state: 'active' | 'recovering' | 'ended' | 'failed' | undefined,
): DaemonResponse {
  if (result.source === 'app-log') {
    return {
      ok: true,
      data: {
        ...result.dump,
        active,
        state: state ?? 'inactive',
        backend: result.backend,
        notes: result.notes,
      },
    };
  }

  return {
    ok: true,
    data: {
      entries: result.entries,
      active: true,
      state: 'active',
      backend: result.backend,
      include: request.include,
      matchedLines: result.entries.length,
      scannedLines: result.entries.length,
      limits: {
        maxEntries: request.maxEntries,
        maxPayloadChars: NETWORK_MAX_PAYLOAD_CHARS,
        maxScanLines: result.entries.length,
      },
      notes: result.notes,
    },
  };
}
