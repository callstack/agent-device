import type { CloudGrant } from '../connection/cloud-grant.ts';
import {
  fingerprint,
  type RemoteConnectionState,
} from '@agent-device/remote/remote-connection-state';
import type { CliFlags } from '@agent-device/contracts/command';
import type {
  ConfiguredConnectionVerification,
  ConnectVerification,
} from '../connection/connect-provider-adapters.ts';
import { connectionProviderCapabilities } from '../connection/provider-policy.ts';
import { renderConnectTimings, type ConnectTiming } from '../connection/connect-timings.ts';
import { shellQuoteIfNeeded } from '@agent-device/kernel/device-shell';

export type ConnectReadiness = ConnectVerification & {
  preparationMessage: string;
  nextSteps: string[];
  notes?: string[];
};

export type RuntimePreparationNotice = {
  status: 'deferred';
  message: string;
  nextStep: string;
};

export type LeasePreparationNotice = {
  status: 'deferred';
  message: string;
  nextSteps: string[];
};

export type PreviousLeaseReleaseNotice = {
  status: 'unreleased';
  message: string;
};

export function buildLeasePreparationNotice(
  state: RemoteConnectionState,
  verification: ConnectVerification | undefined,
  env: NodeJS.ProcessEnv,
): LeasePreparationNotice | undefined {
  if (state.leaseId || state.cloudSession) return undefined;
  if (isConfiguredAwsConnection(state, verification) && verification.app?.status === 'missing') {
    return {
      status: 'deferred',
      nextSteps: buildConnectWorkflow(state, verification, env).nextSteps,
      message: 'Set awsAppArn to the uploaded app ARN in the remote config before opening the app.',
    };
  }
  const capabilities = connectionProviderCapabilities(state.leaseProvider, env);
  const leaseKind = capabilities.leaseKind;
  if (leaseKind === 'proxy') {
    return {
      status: 'deferred',
      nextSteps: buildConnectWorkflow(state, verification, env).nextSteps,
      message:
        'No live device session has been created. Run devices to inspect inventory without allocating, then open when ready.',
    };
  }
  if (capabilities.supportsDeferredAppSelection) {
    return {
      status: 'deferred',
      nextSteps: buildConnectWorkflow(state, verification, env).nextSteps,
      message:
        'No live device session has been created. Run apps to inspect uploaded assets without allocating; open <uploaded-asset-name> creates the instance.',
    };
  }
  if (leaseKind === 'direct-device-provider' || isConfiguredAwsConnection(state, verification)) {
    return {
      status: 'deferred',
      nextSteps: buildConnectWorkflow(state, verification, env).nextSteps,
      message:
        'No live device session has been created. The first device command shown below will allocate one.',
    };
  }
  const needsPlatform =
    state.platform === undefined && state.leaseBackend === undefined
      ? ' Add --platform ios|android if the profile does not set a platform.'
      : '';
  return {
    status: 'deferred',
    nextSteps: scopeNextSteps(state, [
      'agent-device install-from-source <artifact-url> --platform ios|android',
      'agent-device open <app-id> --relaunch',
      'agent-device snapshot -i',
      'agent-device devices',
    ]),
    message:
      'No live device session has been created. Run a device command when ready to allocate or refresh the lease.' +
      needsPlatform,
  };
}

export function presentConnectReadiness(
  state: RemoteConnectionState,
  verification: ConnectVerification,
  env: NodeJS.ProcessEnv,
  flags: Pick<CliFlags, 'awsAppArn'> = {},
): ConnectReadiness {
  const configured =
    isConfiguredAwsConnection(state, verification) && !flags.awsAppArn
      ? {
          ...verification,
          app: {
            status: 'missing' as const,
            message: 'Attach an uploaded app before allocating a device.',
          },
        }
      : verification;
  return {
    ...configured,
    preparationMessage: state.cloudSession
      ? 'The hosted device is ready.'
      : (buildLeasePreparationNotice(state, configured, env)?.message ??
        'No live device session has been created.'),
    ...buildConnectWorkflow(state, configured, env),
  };
}

function isConfiguredAwsConnection(
  state: RemoteConnectionState,
  verification: ConnectVerification | undefined,
): verification is ConfiguredConnectionVerification {
  return (
    state.leaseProvider === 'aws-device-farm' &&
    verification !== undefined &&
    'status' in verification &&
    verification.status === 'configured'
  );
}

type ConnectionPresentation = CloudGrant & {
  state: RemoteConnectionState;
  readiness?: ConnectReadiness;
  runtimePreparation?: RuntimePreparationNotice;
  previousLeaseNotice?: PreviousLeaseReleaseNotice;
  env: NodeJS.ProcessEnv;
  fallbackFrom?: string[];
  hostedReadiness?: HostedReadinessResult;
  /** Adds the stage timings of a hosted connect. */
  verbose?: boolean;
};

export function renderConnectSuccess(options: ConnectionPresentation): string {
  const { state, readiness, runtimePreparation, previousLeaseNotice, env } = options;
  if (!readiness) {
    const leasePreparation = buildLeasePreparationNotice(state, undefined, env);
    return [
      `Configured remote session "${state.session}" tenant "${state.tenant}" run "${state.runId}"${state.leaseId ? ` lease ${state.leaseId}` : ''}.`,
      leasePreparation?.message,
      runtimePreparation?.message,
      previousLeaseNotice?.message,
    ]
      .filter((line): line is string => Boolean(line))
      .join('\n');
  }
  const status = connectionVerificationStatus(readiness);
  const lines = [
    `${status === 'verified' ? 'Connected' : 'Configured'} successfully with ${readiness.service}.`,
    `${status === 'verified' ? 'Verified' : 'Status'}: ${readiness.verificationMessage}`,
  ];
  lines.push(...renderBookingDetails(options));
  if (readiness.project) {
    lines.push(`Project: ${readiness.project.name ?? readiness.project.reference} — verified`);
  }
  if (readiness.device) lines.push(renderDevice(readiness.device));
  if (readiness.app) lines.push(renderApp(state, readiness.app, env));
  lines.push(
    ...renderReadinessLines(options.hostedReadiness, readiness.preparationMessage, options.verbose),
  );
  lines.push('Next:');
  lines.push(...readiness.nextSteps.map((step) => `  ${step}`));
  lines.push(...(readiness.notes ?? []));
  if (runtimePreparation) lines.push(runtimePreparation.message);
  if (previousLeaseNotice) lines.push(previousLeaseNotice.message);
  return lines.join('\n');
}

function renderBookingDetails(options: ConnectionPresentation): string[] {
  const lines: string[] = [];
  if (options.state.cloudSession && options.fallbackFrom?.length) {
    lines.push(renderVendorFallback(options.state.cloudSession.vendor, options.fallbackFrom));
  }
  if (options.cheaperOffers?.length) {
    const rates = options.cheaperOffers.map((o) => `${o.vendor} ($${o.usdPerMinute}/min)`);
    lines.push(`Skipped cheaper offers: ${rates.join(', ')}.`);
  }
  if (options.metroMechanism) lines.push(`Metro route: ${options.metroMechanism}.`);
  return lines;
}

function renderVendorFallback(vendor: string, unavailable: string[]): string {
  const verb = unavailable.length === 1 ? 'was' : 'were';
  return `Using ${vendor}. ${unavailable.join(', ')} ${verb} unavailable.`;
}

/**
 * A hosted connection answered a fresh OS read on its device; elapsed is null after a restart.
 * `device` is the granted device, when its model or OS is known. The timings are the client stages
 * of this connect, when it ran them.
 */
export type HostedReadinessResult = {
  elapsedMs: number | null;
  device?: { model?: string; osVersion?: string };
  timings?: readonly ConnectTiming[];
};

/** The granted device and readiness lines of a hosted connection, or the preparation message. */
function renderReadinessLines(
  hosted: HostedReadinessResult | undefined,
  preparationMessage: string,
  verbose: boolean | undefined,
): string[] {
  if (!hosted) return [preparationMessage];
  const device = hosted.device
    ? [`Device: ${[hosted.device.model, hosted.device.osVersion].filter(Boolean).join(', ')}`]
    : [];
  return [...device, renderHostedReadiness(hosted, verbose)];
}

function renderHostedReadiness(
  { elapsedMs, timings }: HostedReadinessResult,
  verbose: boolean | undefined,
): string {
  const elapsed = elapsedMs === null ? '' : ` in ${(elapsedMs / 1_000).toFixed(1)}s`;
  const ready = `The hosted device is ready: it answered a fresh OS read${elapsed}. The next command uses it directly.`;
  return verbose && timings?.length ? `${ready}\n${renderConnectTimings(timings)}` : ready;
}

export function serializeConnectionState(options: ConnectionPresentation): Record<string, unknown> {
  const { state, runtimePreparation, readiness, previousLeaseNotice, env } = options;
  const leasePreparation = buildLeasePreparationNotice(state, readiness, env);
  return {
    connected: true,
    session: state.session,
    tenant: state.tenant,
    runId: state.runId,
    leaseAllocated: Boolean(state.leaseId),
    leaseId: state.leaseId,
    leaseBackend: state.leaseBackend,
    leaseProvider: state.leaseProvider,
    platform: state.platform,
    target: state.target,
    remoteConfig: state.remoteConfigPath,
    remoteConfigHash: state.remoteConfigHash,
    daemonBaseUrlFingerprint: fingerprint(state.daemon?.baseUrl),
    liveSession: buildLiveSessionField(state),
    ...(state.cloudSession
      ? {
          cloudSessionId: state.cloudSession.id,
          vendor: state.cloudSession.vendor,
          deadlineAt: state.cloudSession.deadlineAt,
          viewerAvailable: state.cloudSession.viewerAvailable === true,
          ...(options.cheaperOffers ? { cheaperOffers: options.cheaperOffers } : {}),
          ...(options.fallbackFrom?.length ? { fallbackFrom: options.fallbackFrom } : {}),
          ...(options.hostedReadiness
            ? {
                ready: true,
                readyElapsedMs: options.hostedReadiness.elapsedMs,
                ...(options.hostedReadiness.device
                  ? { grantedDevice: options.hostedReadiness.device }
                  : {}),
                ...(options.hostedReadiness.timings
                  ? { timings: options.hostedReadiness.timings }
                  : {}),
              }
            : {}),
        }
      : {}),
    ...buildReadinessFields(readiness, leasePreparation),
    metro: {
      ...(state.metro
        ? { prepared: true, projectRoot: state.metro.projectRoot }
        : { prepared: false }),
      ...(options.metroMechanism ? { mechanism: options.metroMechanism } : {}),
    },
    ...buildConnectionNoticeFields({ leasePreparation, runtimePreparation, previousLeaseNotice }),
    connectedAt: state.connectedAt,
    updatedAt: state.updatedAt,
  };
}

function buildLiveSessionField(state: RemoteConnectionState): Record<string, unknown> {
  return {
    status: state.leaseId || state.cloudSession ? 'created' : 'not-created',
    ...(state.leaseId ? { leaseId: state.leaseId } : {}),
  };
}

function buildReadinessFields(
  readiness: ConnectReadiness | undefined,
  leasePreparation: LeasePreparationNotice | undefined,
): Record<string, unknown> {
  if (!readiness) return {};
  return {
    verification: {
      status: connectionVerificationStatus(readiness),
      service: readiness.service,
      message: readiness.verificationMessage,
      ...(readiness.project ? { project: readiness.project } : {}),
    },
    ...(readiness.device ? { device: readiness.device } : {}),
    ...(readiness.app ? { app: readiness.app } : {}),
    nextSteps: readiness.nextSteps ?? leasePreparation?.nextSteps ?? [],
    ...(readiness.notes ? { notes: readiness.notes } : {}),
  };
}

function buildConnectionNoticeFields(options: {
  leasePreparation?: LeasePreparationNotice;
  runtimePreparation?: RuntimePreparationNotice;
  previousLeaseNotice?: PreviousLeaseReleaseNotice;
}): Record<string, unknown> {
  const { leasePreparation, runtimePreparation, previousLeaseNotice } = options;
  return {
    ...(leasePreparation ? { leasePreparation } : {}),
    ...(runtimePreparation ? { runtimePreparation } : {}),
    ...(previousLeaseNotice ? { previousLeaseNotice } : {}),
  };
}

function renderDevice(device: NonNullable<ConnectReadiness['device']>): string {
  const osVersion = 'osVersion' in device ? device.osVersion : undefined;
  const os = [device.platform, osVersion].filter(Boolean).join(' ');
  const detail = os ? ` (${os})` : '';
  return device.status === 'deferred'
    ? `Device: ${device.name ?? 'Provider-selected device'} — allocated on first device command`
    : `Device: ${device.name ?? device.reference ?? 'Configured device'}${detail} — verified`;
}

function renderApp(
  state: RemoteConnectionState,
  app: NonNullable<ConnectReadiness['app']>,
  env: NodeJS.ProcessEnv,
): string {
  if (app.status === 'missing') {
    return `App: ${missingAppLabel(state, env)} — ${app.message ?? 'Install or attach an app before open.'}`;
  }
  const label = app.name ?? app.reference ?? 'configured app';
  const suffix = app.status === 'verified' ? 'verified' : (app.message ?? 'configured');
  return `App: ${label} — ${suffix}`;
}

function buildConnectWorkflow(
  state: RemoteConnectionState,
  verification: ConnectVerification | undefined,
  env: NodeJS.ProcessEnv,
): Pick<ConnectReadiness, 'nextSteps' | 'notes'> {
  if (isConfiguredAwsConnection(state, verification) && verification.app?.status === 'missing') {
    return { nextSteps: ['Repeat your original connect invocation with --force.'] };
  }
  const workflow = buildUnscopedConnectWorkflow(state, verification, env);
  return { ...workflow, nextSteps: scopeNextSteps(state, workflow.nextSteps) };
}

function buildUnscopedConnectWorkflow(
  state: RemoteConnectionState,
  verification: ConnectVerification | undefined,
  env: NodeJS.ProcessEnv,
): Pick<ConnectReadiness, 'nextSteps' | 'notes'> {
  const capabilities = connectionProviderCapabilities(state.leaseProvider, env);
  const leaseKind = capabilities.leaseKind;
  if (leaseKind === 'proxy') {
    return {
      nextSteps: [
        'agent-device devices',
        `agent-device open ${appIdPlaceholder(state.platform)} --relaunch`,
      ],
    };
  }
  if (capabilities.supportsDeferredAppSelection) {
    return {
      nextSteps: ['agent-device apps', 'agent-device open <uploaded-asset-name>'],
      ...(requiresInstall(verification)
        ? {
            notes: [
              `For a local app file, run ${scopeNextSteps(state, installThenOpenWorkflow(state)).join(' then ')}.`,
            ],
          }
        : {}),
    };
  }
  if (!verification && leaseKind === 'direct-device-provider') {
    return { nextSteps: defaultDirectProviderLifecycle() };
  }
  const appMissing = verification?.app?.status === 'missing';
  return {
    nextSteps: requiresInstall(verification)
      ? installThenOpenWorkflow(state)
      : [...missingAttachedAppRecovery(verification), ...openWorkflow(state).nextSteps],
    ...(supportsProviderArtifacts(verification, env)
      ? { notes: providerArtifactNotes(state, !appMissing) }
      : {}),
  };
}

function requiresInstall(verification?: ConnectVerification): boolean {
  return verification?.app?.status === 'missing' && verification.device?.status === 'deferred';
}

function supportsProviderArtifacts(
  verification: ConnectVerification | undefined,
  env: NodeJS.ProcessEnv,
): boolean {
  return connectionProviderCapabilities(verification?.provider, env).supportsArtifacts;
}

function missingAttachedAppRecovery(verification?: ConnectVerification): string[] {
  if (
    verification?.app?.status !== 'missing' ||
    !verification.project?.reference ||
    !verification.device?.reference
  ) {
    return [];
  }
  return [
    `agent-device connect aws-device-farm --platform ${verification.device.platform} --aws-project-arn ${verification.project.reference} --aws-device-arn ${verification.device.reference} --aws-app-arn <arn> --force`,
  ];
}

function providerArtifactNotes(state: RemoteConnectionState, includeAppIdNote: boolean): string[] {
  return [
    ...(includeAppIdNote
      ? ['Use the installed package or bundle identifier in open, not the app artifact name.']
      : []),
    // Notes carry runnable commands too, so they need the same session scoping as
    // nextSteps: an unscoped artifacts call adopts the host-global active connection
    // and can hand back another concurrent job's provider artifacts.
    `After close, run ${scopeCommand(state, 'agent-device artifacts --json')} to check which provider artifacts are available.`,
  ];
}

function openWorkflow(state: RemoteConnectionState): Pick<ConnectReadiness, 'nextSteps'> {
  return {
    nextSteps: [`agent-device open ${appIdPlaceholder(state.platform)} --relaunch`],
  };
}

function installThenOpenWorkflow(state: RemoteConnectionState): string[] {
  const appId = appIdPlaceholder(state.platform);
  return [`agent-device install ${appId} <app-path>`, `agent-device open ${appId} --relaunch`];
}

function connectionVerificationStatus(
  verification: ConnectVerification,
): 'verified' | 'configured' {
  return 'status' in verification ? verification.status : 'verified';
}

function defaultDirectProviderLifecycle(): string[] {
  return [
    'agent-device open <package-or-bundle-id> --relaunch',
    'agent-device snapshot -i',
    'agent-device close',
    'agent-device artifacts --json',
  ];
}

function scopeNextSteps(state: RemoteConnectionState, commands: readonly string[]): string[] {
  return commands.map((command) => scopeCommand(state, command));
}

/**
 * The single place a suggested command is bound to the connection it came from.
 * Every command-bearing output — nextSteps, notes, deferred-runtime notices —
 * goes through here so no emitted instruction can resolve against whichever
 * connection happens to be host-global active when the operator runs it.
 */
export function scopeCommand(
  state: Pick<RemoteConnectionState, 'session'>,
  command: string,
): string {
  return `${command} --session ${shellQuoteIfNeeded(state.session)}`;
}

function appIdPlaceholder(platform: RemoteConnectionState['platform']): string {
  return platform === 'ios' ? '<bundle-id>' : '<package-id>';
}

function missingAppLabel(state: RemoteConnectionState, env: NodeJS.ProcessEnv): string {
  const capabilities = connectionProviderCapabilities(state.leaseProvider, env);
  if (state.leaseProvider === 'aws-device-farm' || capabilities.requiresAppAttachment)
    return 'not attached';
  if (capabilities.supportsDeferredAppSelection) {
    return 'not installed yet';
  }
  return 'not available';
}
