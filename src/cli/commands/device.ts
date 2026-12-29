import type { EnvMap, HostEnvironment } from '@agent-device/kernel/source-value';
import { AppError } from '@agent-device/kernel/errors';
import { publicPlatformString, type DeviceInfo } from '@agent-device/kernel/device';
import {
  INCONSISTENT_DEVICE_CLAIM_RECOVERY_NOTE,
  abandonedDeviceClaimReleaseCommand,
  deviceClaimOwnerCannotRelease,
  deviceClaimRefusalReason,
  deviceClaimRequiresStaleInspection,
  inspectDeviceStatus,
  type DeviceClaim,
  type DeviceClaimRefusalReason,
  type InspectedDeviceClaim,
  type DeviceClaimStaleReleaseOutcome,
} from '@agent-device/daemon-contracts/device-claims';
import {
  inspectNewSessionAdmission,
  type ClaimRecoveryRetentionReason,
  type DeviceClaimAdmission,
} from '@agent-device/daemon-contracts/device-claim-recovery';
import { shellQuoteIfNeeded } from '@agent-device/kernel/device-shell';
import { writeCommandOutput } from './shared.ts';
import type { CliFlags } from '@agent-device/contracts/command';
import type { ClientCommandHandler } from './router-types.ts';

// Loaded dynamically by dedicatedCliCommandHandlerLoaders in router.ts.
export const deviceCommand: ClientCommandHandler = async ({ positionals, flags, host }) => {
  if (positionals.length !== 1 || (positionals[0] !== 'status' && positionals[0] !== 'release')) {
    throw new AppError('INVALID_ARGS', 'device accepts only: status, release');
  }
  if (positionals[0] === 'release') return await runDeviceRelease(flags, host);
  const status = inspectDeviceStatus(
    {
      platform: flags.platform,
      device: flags.device,
      udid: flags.udid,
      serial: flags.serial,
    },
    host.env,
  );
  const inspectedClaims = status.claims;
  const staleClaims = inspectedClaims.filter((claim) =>
    deviceClaimRequiresStaleInspection(claim.classification),
  );
  const visible = flags.stale
    ? staleClaims
    : inspectedClaims.filter((claim) => !deviceClaimRequiresStaleInspection(claim.classification));
  const claims = visible.map(serializeClaim);
  // Acquirability is a --json answer: each device weighs every claim, so the human view, which
  // renders claims and notices, never pays for it.
  const devices = flags.json ? await reportDeviceAcquirability(status, host.env) : [];
  const data = {
    claims,
    ...(flags.stale ? {} : { hiddenStaleClaims: staleClaims.length }),
    devices,
  };
  await writeCommandOutput(flags, data, () =>
    renderDeviceStatus(claims, {
      staleOnly: flags.stale === true,
      hiddenStaleClaims: staleClaims.length,
      staleCommand: buildStaleInspectionCommand(flags, 'status'),
      releasableClaims: staleClaims.filter((claim) =>
        deviceClaimOwnerCannotRelease(claim.classification),
      ).length,
      releaseCommand: buildStaleInspectionCommand(flags, 'release'),
    }),
  );
  return true;
};

type DeviceAcquirabilityBlockReason = DeviceClaimRefusalReason | ClaimRecoveryRetentionReason;

type DeviceAcquirabilityReport = {
  deviceKey: string;
  device: Record<string, unknown>;
  acquirable: boolean;
  /** Why a new session cannot take it now, and the holder to act on; absent when it can. */
  blockedBy?: DeviceAcquirabilityBlockReason;
  owner?: { session: string; workspace: string; stateDir: string };
};

/**
 * Whether a new session can take each device a selected claim names, answered by the admission
 * verdict acquisition checks first, so claim order, canonical claim paths and unreadable claims
 * follow `open`. One entry per device, in inspection order.
 *
 * Every device a claim names is reported, including one whose only claims are the stale ones this
 * view hides: their owner being reclaimable is exactly why they are hidden, and a caller choosing a
 * device needs that answer without asking for the hidden records. A device no claim names is absent;
 * `agent-device devices` is what enumerates devices. Only a reported entry carries an answer, so a
 * device that is unreported for another reason, such as a host whose live claims name only its own
 * app devices, is not thereby acquirable.
 *
 * A reclaimable owner with an open durable resource is reported as blocked by that resource's
 * pending cleanup: `open` settles it through recovery, which status never runs.
 */
async function reportDeviceAcquirability(
  status: ReturnType<typeof inspectDeviceStatus>,
  env: EnvMap,
): Promise<DeviceAcquirabilityReport[]> {
  const reports: DeviceAcquirabilityReport[] = [];
  const seen = new Set<string>();
  for (const entry of status.claims) {
    const deviceKey = entry.deviceKey;
    const device = entry.claim?.device;
    if (!deviceKey || !device || seen.has(deviceKey)) continue;
    seen.add(deviceKey);
    const { family, ...identity } = device;
    const admission = await inspectNewSessionAdmission({
      device: { ...identity, platform: family } satisfies DeviceInfo,
      env,
      observationFor: status.observationFor,
    });
    const { blockedBy, holder } = describeAdmission(admission);
    reports.push({
      deviceKey,
      device: serializeClaimDevice(device),
      acquirable: blockedBy === undefined,
      ...(blockedBy ? { blockedBy } : {}),
      ...(holder
        ? {
            owner: {
              session: holder.session,
              workspace: holder.workspace,
              stateDir: holder.stateDir,
            },
          }
        : {}),
    });
  }
  return reports;
}

function describeAdmission(admission: DeviceClaimAdmission): {
  blockedBy?: DeviceAcquirabilityBlockReason;
  holder?: DeviceClaim;
} {
  if (admission.status === 'refused') {
    return {
      blockedBy:
        admission.retainedBy ?? deviceClaimRefusalReason(admission.conflict.classification),
      holder: admission.conflict.claim,
    };
  }
  for (const { claim, recovery } of admission.reclaimed) {
    const kind = recovery?.status === 'inspectable' ? recovery.recoveryKinds[0] : undefined;
    if (kind) return { blockedBy: `${kind}-cleanup-pending`, holder: claim };
  }
  return { holder: admission.reclaimed[0]?.claim };
}

/**
 * `device release --stale`: settle and clear matching claims whose owner
 * provably cannot release them. Everything else fails closed and is reported
 * with the reason, so a live or uncertain owner is never interrupted.
 */
async function runDeviceRelease(flags: CliFlags, host: HostEnvironment): Promise<boolean> {
  if (flags.stale !== true) {
    throw new AppError(
      'INVALID_ARGS',
      'device release only releases claims with a reclaimable owner; pass --stale to confirm.',
      {
        hint: 'A live owner is released by closing its session from its own workspace, or by stopping its daemon: agent-device daemon stop --state-dir <owner state dir>.',
      },
    );
  }
  const { runStaleDeviceClaimRelease } = await import('../../platform-runtime-claim-recovery.ts');
  await runStaleDeviceClaimRelease(
    {
      platform: flags.platform,
      device: flags.device,
      udid: flags.udid,
      serial: flags.serial,
    },
    host,
    {
      stateDir: flags.stateDir,
      afterOutcomes: async (outcomes) => {
        const data = {
          released: outcomes
            .filter((outcome) => outcome.status === 'released')
            .map(serializeOutcome),
          retained: outcomes
            .filter((outcome) => outcome.status === 'retained')
            .map(serializeOutcome),
          refused: outcomes.filter((outcome) => outcome.status === 'refused').map(serializeOutcome),
          changed: outcomes.filter((outcome) => outcome.status === 'changed').map(serializeOutcome),
        };
        await writeCommandOutput(flags, data, () => renderDeviceRelease(outcomes));
      },
    },
  );
  return true;
}

function serializeOutcome(outcome: DeviceClaimStaleReleaseOutcome): Record<string, unknown> {
  // The claim carries its release token, which output never shows.
  const { device, claim: _claim, ...rest } = outcome;
  return {
    ...rest,
    ...(device ? { device: serializeClaimDevice(device) } : {}),
    ...(outcome.classification === 'inconsistent'
      ? { manualRecovery: INCONSISTENT_DEVICE_CLAIM_RECOVERY_NOTE }
      : {}),
  };
}

function renderDeviceRelease(outcomes: DeviceClaimStaleReleaseOutcome[]): string {
  if (outcomes.length === 0) return 'No local device claims matched.';
  return outcomes.map(renderReleaseOutcomeLine).join('\n');
}

function renderReleaseOutcomeLine(outcome: DeviceClaimStaleReleaseOutcome): string {
  const label = outcome.device
    ? `${publicPlatformString({ platform: outcome.device.family, appleOs: outcome.device.appleOs })} ${outcome.device.name}`
    : (outcome.deviceKey ?? outcome.fileName);
  const owner = renderOutcomeOwner(outcome);
  switch (outcome.status) {
    case 'released':
      return `released ${label}${owner}`;
    case 'retained':
      return `retained ${label}${owner} — resources not settled (${outcome.reason}); the claim stays until they are.`;
    case 'refused':
      return `refused ${label}${owner} — ${outcome.reason} (${outcome.classification}); ${releaseRefusalHint(outcome)}`;
    case 'changed':
      return `changed ${label} — the claim changed while releasing; re-run device status.`;
  }
}

function renderOutcomeOwner(outcome: DeviceClaimStaleReleaseOutcome): string {
  return outcome.session ? ` session=${outcome.session} workspace=${outcome.workspace}` : '';
}

const NOTHING_RELEASED_NOTE = 'only reclaimable owners are released; nothing was changed.';

function releaseRefusalHint(outcome: DeviceClaimStaleReleaseOutcome): string {
  switch (outcome.classification) {
    case 'abandoned':
      return abandonedRefusalHint(outcome);
    case 'live':
    case 'owner-state-dir-gone':
      return outcome.stateDir
        ? `close the owning session from its workspace, or stop its daemon: agent-device daemon stop --state-dir ${shellQuoteIfNeeded(outcome.stateDir)}`
        : 'close the owning session from its workspace first.';
    case 'inconsistent':
      return claimFileHint(outcome, INCONSISTENT_DEVICE_CLAIM_RECOVERY_NOTE);
    case 'unknown':
      return outcome.error ? claimFileHint(outcome, NOTHING_RELEASED_NOTE) : NOTHING_RELEASED_NOTE;
    case 'owner-process-dead':
    case 'owner-process-reused':
    case 'owner-daemon-superseded':
      return NOTHING_RELEASED_NOTE;
  }
}

function abandonedRefusalHint({ claim }: DeviceClaimStaleReleaseOutcome): string {
  if (!claim) return NOTHING_RELEASED_NOTE;
  const close = abandonedDeviceClaimReleaseCommand(claim, shellQuoteIfNeeded);
  return close
    ? `no session holds it; release it with: ${close} (this also ends a session of that name on this device)`
    : `no session holds it and close cannot release it; stop its daemon: agent-device daemon stop --state-dir ${shellQuoteIfNeeded(claim.stateDir)}`;
}

function claimFileHint(outcome: DeviceClaimStaleReleaseOutcome, note: string): string {
  return [
    outcome.filePath ? `path=${outcome.filePath}` : null,
    outcome.error ? `error=${outcome.error}` : null,
    note,
  ]
    .filter((part): part is string => Boolean(part))
    .join('; ');
}

function serializeClaim(entry: InspectedDeviceClaim): Record<string, unknown> {
  const record = entry.claim;
  return {
    ...(entry.deviceKey ? { deviceKey: entry.deviceKey } : {}),
    ...(!record ? { fileName: entry.fileName } : {}),
    ...(!record && entry.filePath ? { filePath: entry.filePath } : {}),
    classification: entry.classification,
    ...(record ? { device: serializeClaimDevice(record.device) } : {}),
    ...(entry.claim
      ? {
          owner: {
            session: entry.claim.session,
            workspace: entry.claim.workspace,
            stateDir: entry.claim.stateDir,
            pid: entry.claim.ownerPid,
            startTime: entry.claim.ownerStartTime,
          },
        }
      : {}),
    ...(entry.error ? { error: entry.error } : {}),
    ...(entry.classification === 'inconsistent'
      ? { manualRecovery: INCONSISTENT_DEVICE_CLAIM_RECOVERY_NOTE }
      : {}),
  };
}

function serializeClaimDevice(device: NonNullable<InspectedDeviceClaim['claim']>['device']) {
  const { family, ...rest } = device;
  return {
    ...rest,
    platform: publicPlatformString({ platform: family, appleOs: device.appleOs }),
  };
}

type DeviceStatusRenderOptions = {
  staleOnly: boolean;
  hiddenStaleClaims: number;
  staleCommand: string;
  releasableClaims: number;
  releaseCommand: string;
};

function renderDeviceStatus(
  claims: Record<string, unknown>[],
  options: DeviceStatusRenderOptions,
): string {
  const claimLines = claims.map(renderClaimLine);
  if (claimLines.length === 0) {
    if (options.staleOnly) return 'No stale local device claims found.';
    if (options.hiddenStaleClaims === 0) return 'No local device claims found.';
  }
  return [
    // Without this the all-stale case renders only the hidden-claim notice, so
    // the answer to "what holds this device" reads as a maintenance warning.
    ...(claimLines.length === 0 ? ['No live local device claims found.'] : claimLines),
    ...deviceStatusNoticeLines(options),
  ].join('\n');
}

function deviceStatusNoticeLines(options: DeviceStatusRenderOptions): string[] {
  if (options.staleOnly) {
    return options.releasableClaims > 0
      ? [`Release reclaimable owners with: ${options.releaseCommand}`]
      : [];
  }
  if (options.hiddenStaleClaims === 0) return [];
  const noun = options.hiddenStaleClaims === 1 ? 'claim' : 'claims';
  return [
    `${options.hiddenStaleClaims} stale ${noun} hidden; inspect with: ${options.staleCommand}`,
  ];
}

function renderClaimLine(claim: Record<string, unknown>): string {
  const base = `${renderClaimLabel(claim)}: ${claim.classification}${renderClaimOwner(claim.owner)}`;
  if (claim.classification === 'inconsistent') {
    const details = [
      typeof claim.filePath === 'string' ? `path=${claim.filePath}` : null,
      typeof claim.error === 'string' ? `error=${claim.error}` : null,
      typeof claim.manualRecovery === 'string' ? claim.manualRecovery : null,
    ].filter((part): part is string => Boolean(part));
    return details.length > 0 ? `${base} — ${details.join('; ')}` : base;
  }
  if (!claim.owner && typeof claim.error === 'string') {
    const pathPart = typeof claim.filePath === 'string' ? `path=${claim.filePath}; ` : '';
    return `${base} — ${pathPart}error=${claim.error}`;
  }
  return base;
}

function renderClaimLabel(claim: Record<string, unknown>): string {
  const device = claim.device as { platform?: string; id?: string; name?: string } | undefined;
  if (!device) return String(claim.deviceKey ?? claim.fileName ?? 'claim');
  return `${device.platform ?? 'unknown'} ${device.name ?? device.id ?? 'claim'}`;
}

function renderClaimOwner(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  const owner = value as { session?: string; workspace?: string };
  return ` session=${owner.session} workspace=${owner.workspace}`;
}

function buildStaleInspectionCommand(
  flags: {
    platform?: string;
    device?: string;
    udid?: string;
    serial?: string;
  },
  subcommand: 'status' | 'release',
): string {
  const selectors = [
    flags.platform ? `--platform ${shellQuoteIfNeeded(flags.platform)}` : null,
    flags.device ? `--device ${shellQuoteIfNeeded(flags.device)}` : null,
    flags.udid ? `--udid ${shellQuoteIfNeeded(flags.udid)}` : null,
    flags.serial ? `--serial ${shellQuoteIfNeeded(flags.serial)}` : null,
  ].filter((part): part is string => Boolean(part));
  return [`agent-device device ${subcommand}`, ...selectors, '--stale'].join(' ');
}
