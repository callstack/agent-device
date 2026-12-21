import { detectProjectRuntimeKind } from '@agent-device/host-kit/project-runtime';
import { publicPlatformString } from '@agent-device/kernel/device';
import { shellQuoteIfNeeded } from '@agent-device/kernel/device-shell';
import type { SessionStore } from '../../core/session-store.ts';
import type { DaemonRequest } from '../../core/daemon-request.ts';
import type { SessionState } from '../../core/session-state.ts';
import { createSessionVisibilityPredicate } from '../session-routing.ts';
import type { DoctorOptions } from './session-doctor-types.ts';
import type { DoctorCheck, DoctorKind } from '@agent-device/contracts/observability';

const DEFAULT_METRO_HOST = '127.0.0.1';
const DEFAULT_METRO_PORT = 8081;
const REMOTE_CONNECTION_FLAG_KEYS = [
  'daemonBaseUrl',
  'tenant',
  'runId',
  'leaseId',
  'leaseProvider',
] as const;
const REMOTE_PROVIDER_FLAG_KEYS = [
  'provider',
  'providerSessionId',
  'providerApp',
  'providerOsVersion',
  'providerDeviceType',
  'providerProject',
  'providerBuild',
  'providerSessionName',
  'providerDeviceOrientation',
  'providerGeoLocation',
  'providerTimezone',
  'providerAppiumVersion',
  'providerLanguage',
  'providerLocale',
  'providerNetworkProfile',
  'providerCustomNetwork',
  'providerNoResignApp',
  'providerNetworkLogs',
  'providerNetworkHosts',
  'providerEgressHosts',
  'awsProjectArn',
  'awsDeviceArn',
  'awsAppArn',
  'awsRegion',
  'awsInteractionMode',
] as const;

export function readDoctorOptions(
  req: DaemonRequest,
  session: SessionState | undefined,
): DoctorOptions {
  const kind = detectProjectRuntimeKind(req.meta?.cwd);
  const targetApp = readNonEmptyString(req.flags?.targetApp) ?? session?.appBundleId;
  const metroHost = readNonEmptyString(req.runtime?.metroHost) ?? DEFAULT_METRO_HOST;
  const metroPort = readPositivePort(req.runtime?.metroPort) ?? DEFAULT_METRO_PORT;
  return {
    targetApp,
    metroHost,
    metroPort,
    kind,
    remote: req.flags?.remote === true,
    probeCopy: req.flags?.probeCopy === true,
    shouldProbeMetro: shouldProbeMetro(req, kind),
  };
}

export function remoteConnectionChecks(
  req: DaemonRequest,
  options: { required?: boolean } = {},
): DoctorCheck[] {
  const evidence = remoteConnectionEvidence(req);
  if (!evidence) {
    if (!options.required) return [];
    return [
      {
        id: 'remote-connection',
        status: 'fail',
        summary: 'No remote daemon/session or provider scope is configured.',
        hint: 'Use connect, --remote-config <path>, or direct remote/provider flags for the command.',
      },
    ];
  }
  return [
    {
      id: 'remote-connection',
      status: options.required ? 'pass' : 'info',
      summary: 'Remote daemon/session or provider scope is configured.',
      evidence,
    },
  ];
}

export function sessionChecks(
  req: DaemonRequest,
  sessionStore: SessionStore,
  sessionName: string,
  session: SessionState | undefined,
  options: { remote?: boolean } = {},
): DoctorCheck[] {
  // Candidates report their ADDRESS — the string `close --session` actually accepts — and the
  // current session is excluded by address too: two cwd-scoped sessions share the name
  // `default`, so a name compare would hide them from each other (#2031/#1394). A session of
  // another proxy client is not listed at all: the doctor reports it the way it reports nothing
  // (#4923).
  const nameableToRequest = createSessionVisibilityPredicate(req);
  const sameDeviceSessions = session
    ? sessionStore
        .listRefs()
        .filter(
          (candidate) =>
            candidate.address !== sessionName &&
            nameableToRequest(candidate.session) &&
            candidate.session.device.platform === session.device.platform &&
            candidate.session.device.id === session.device.id,
        )
        .map((candidate) => candidate.address)
    : [];

  if (!session) {
    return [
      {
        id: 'session',
        status: 'info',
        summary: options.remote
          ? 'No active session. Remote doctor will use configured remote scope.'
          : 'No active session. Doctor will use device inventory only.',
        hint: 'This is expected before a run. Use open when app foreground state matters.',
      },
    ];
  }

  const [otherSession] = sameDeviceSessions;
  return [
    {
      id: 'session',
      status: sameDeviceSessions.length > 0 ? 'warn' : 'pass',
      summary:
        sameDeviceSessions.length > 0
          ? `Other active sessions target the same device: ${sameDeviceSessions.join(', ')}`
          : `Active session ${session.name} targets ${session.device.name}`,
      // No `command`: agents run that field verbatim, and the daemon cannot tell whether another
      // session is the caller's, so the close stays conditional in the hint.
      hint:
        otherSession !== undefined
          ? `Before a QA run, run agent-device close --session ${shellQuoteIfNeeded(otherSession)} --platform ${publicPlatformString(session.device)} only if that session is yours and left from an old attempt.`
          : undefined,
      evidence: {
        session: sessionName,
        sameDeviceSessions,
        sessionStateDir: sessionStore.resolveSessionDir(sessionName),
      },
    },
  ];
}

function shouldProbeMetro(req: DaemonRequest, kind: DoctorKind): boolean {
  if (req.internal?.publicNetworkOnly) return false;
  return (
    kind !== 'auto' ||
    typeof req.runtime?.metroPort === 'number' ||
    typeof req.runtime?.metroHost === 'string'
  );
}

function remoteConnectionEvidence(req: DaemonRequest): Record<string, unknown> | undefined {
  const configured = Object.fromEntries(
    // An opt-in boolean counts only when it is on.
    [...REMOTE_CONNECTION_FLAG_KEYS, ...REMOTE_PROVIDER_FLAG_KEYS].flatMap((key) =>
      typeof req.flags?.[key] === 'string' || req.flags?.[key] === true
        ? [[key, '<configured>']]
        : [],
    ),
  );
  const evidence = {
    ...configured,
    ...(req.flags?.sessionIsolation === 'tenant' ? { sessionIsolation: 'tenant' } : {}),
  };
  return Object.keys(evidence).length > 0 ? evidence : undefined;
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function readPositivePort(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}
