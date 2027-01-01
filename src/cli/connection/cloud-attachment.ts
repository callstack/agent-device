import {
  isCloudPlatform,
  type HostedPluginAttachment,
} from '@agent-device/contracts/hosted-attachment';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import type { DaemonTransport } from '@agent-device/daemon-client';
import type { CliFlags } from '@agent-device/contracts/command';
import { publishFileSync } from '@agent-device/host-kit/file';
import { registerDiagnosticSensitiveValue } from '@agent-device/host-kit/diagnostics';
import { AppError, CLOUD_ATTACHMENT_REASONS, type ReasonTable } from '@agent-device/kernel/errors';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type { DeviceTarget } from '@agent-device/kernel/device';
import type {
  CloudSessionBinding,
  RemoteConnectionState,
} from '@agent-device/remote/remote-connection-state';
import type { HostedConnectionLease } from '../commands/connection-lease-policy.ts';
import { isLegacyCloudProfile } from './active-connection.ts';
import {
  hostedPluginDaemonDir,
  inspectSavedPluginAttachment,
  requireHostedPlugin,
} from './cloud-plugin-attachment.ts';
import {
  attachmentInput,
  parseCloudAttachment,
  type CloudAttachment,
  type PluginCloudAttachment,
} from './cloud-attachment-schema.ts';
import { asCloudRecord } from '../cloud-response.ts';
import { requireConnectionTarget } from './generated-config.ts';
import {
  admitCloudCredentialDirectory,
  bookingDeadline,
  CLOUD_CONNECTION_REASONS,
  cloudAttachmentPath,
  readCloudCredentialJson,
  cloudConnectionUnavailable,
  readCurrentCloudConnection,
  writeCloudConnection,
  type CloudConnectionRecord,
  withCloudConnectionOwner,
  type ConnectionLocation,
} from './cloud-connection-record.ts';

const SAVED_ATTACHMENT_REASONS = {
  // The saved session attachment is missing, invalid, or for a different transport.
  unavailable: { reason: 'cloud_attachment_unavailable' },
} as const satisfies ReasonTable<'cloud sessions'>;

/**
 * A plugin attachment as the client saves it: bound to one generation, with a revision that every
 * renewal raises. Only the private sidecar holds it.
 */
type SavedPluginAttachment = {
  generation: string;
  revision: number;
  attach: PluginCloudAttachment;
};

export function writeCloudAttachment(
  location: ConnectionLocation,
  attachment: CloudAttachment,
  generation: string,
): void {
  // The pending record makes a partial write unreadable to commands. Write directly so recovery
  // has only one credential file to remove, even if the writer dies mid-write.
  admitCloudCredentialDirectory(location, true);
  const saved =
    attachment.kind === 'plugin'
      ? ({ generation, revision: 1, attach: attachment } satisfies SavedPluginAttachment)
      : attachment;
  fs.writeFileSync(cloudAttachmentPath(location), JSON.stringify(saved), {
    flag: 'wx',
    mode: 0o600,
  });
}

/** Atomically replaces the saved plugin attachment of a generation with its next revision. */
export function replacePluginAttachment(
  location: ConnectionLocation,
  generation: string,
  attachment: PluginCloudAttachment,
  revision: number,
): void {
  if (!admitCloudCredentialDirectory(location, true)) {
    throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.credentialStoreUnsafe.reason);
  }
  publishFileSync({
    destination: cloudAttachmentPath(location),
    contents: JSON.stringify({ generation, revision, attach: attachment }),
    mode: 0o600,
  });
}

function parseSavedAttachment(
  value: unknown,
  session: CloudSessionBinding,
): { attachment: CloudAttachment; revision?: number } | undefined {
  if (session.transport === 'agent-device-daemon') {
    const attachment = parseCloudAttachment(value);
    return attachment?.kind === 'agent-device-daemon' ? { attachment } : undefined;
  }
  const saved = asCloudRecord(value);
  // A sidecar saved from the retired service route form is never driven as a direct attachment.
  const raw = asCloudRecord(saved?.attach);
  if (raw && Object.hasOwn(raw, 'proxyPath')) return undefined;
  const attachment = parseCloudAttachment(saved?.attach);
  if (
    attachment?.kind !== 'plugin' ||
    attachment.plugin !== session.plugin ||
    saved?.generation !== session.generation ||
    !Number.isSafeInteger(saved.revision) ||
    (saved.revision as number) < 1
  )
    return undefined;
  return { attachment, revision: saved.revision as number };
}

/** The saved attachment of a generation; only call it after matching the record to the session. */
export function readSavedCloudAttachment(
  location: ConnectionLocation,
  session: CloudSessionBinding,
): { attachment: CloudAttachment; revision?: number } {
  let saved: ReturnType<typeof parseSavedAttachment>;
  try {
    if (admitCloudCredentialDirectory(location)) {
      saved = parseSavedAttachment(readCloudCredentialJson(cloudAttachmentPath(location)), session);
    }
  } catch (error) {
    if (
      error instanceof AppError &&
      error.details?.reason === CLOUD_CONNECTION_REASONS.credentialStoreUnsafe.reason
    )
      throw error;
    // Handle a missing or invalid attachment with the same recovery command.
  }
  if (!saved) {
    throw new AppError('COMMAND_FAILED', 'Cloud session attachment is unavailable.', {
      reason: SAVED_ATTACHMENT_REASONS.unavailable.reason,
      hint: 'Run agent-device disconnect in this session, then reconnect.',
    });
  }
  return saved;
}

function resolveCloudAttachment(
  location: ConnectionLocation,
  session: CloudSessionBinding,
): CloudAttachment {
  const { attachment } = readSavedCloudAttachment(location, session);
  if (attachment.kind === 'agent-device-daemon') {
    registerDiagnosticSensitiveValue(attachment.daemonAuthToken);
    registerDiagnosticSensitiveValue(attachment.daemonBaseUrl);
  } else {
    registerDiagnosticSensitiveValue(attachment.token);
    for (const value of Object.values(attachment.data)) {
      if (typeof value === 'string' && URL.canParse(value)) registerDiagnosticSensitiveValue(value);
    }
  }
  return attachment;
}

type CloudAttachmentOptions = {
  host: HostEnvironment;
  flags: CliFlags;
  location: ConnectionLocation;
  session: CloudSessionBinding;
};

export async function bindCloudAttachment(options: CloudAttachmentOptions) {
  const { location, session } = options;
  const plugin = await requireSessionPlugin(options);
  return await withCloudConnectionOwner(location, session.generation, () =>
    bindAttachmentFlags(options, false, plugin),
  );
}

/**
 * Binds a generation for the connect owner, which already holds the connection lock: the staged
 * generation of its readiness check, or the committed one it revalidates.
 */
export async function bindOwnedCloudAttachment(options: CloudAttachmentOptions) {
  return bindAttachmentFlags(options, true, await requireSessionPlugin(options));
}

type SessionPlugin = Awaited<ReturnType<typeof requireHostedPlugin>> | undefined;

/** The installed plugin that drives the session, if any. */
async function requireSessionPlugin({
  host,
  session,
}: CloudAttachmentOptions): Promise<SessionPlugin> {
  if (session.plugin === undefined) return undefined;
  return await requireHostedPlugin(session.plugin, host.env);
}

/** What the CLI hands the attachment daemon it launches, in `AGENT_DEVICE_HOSTED_ATTACHMENT`. */
type HostedDaemonLaunch = ConnectionLocation & { generation: string; keepsIdleDevice: boolean };

export type BoundCloudAttachment = ReturnType<typeof bindAttachmentFlags>;

function readOwnedGeneration(location: ConnectionLocation, generation: string, owner: boolean) {
  return readCurrentCloudConnection(location, generation, owner ? 'staged' : 'committed');
}

function bindAttachmentFlags(
  options: CloudAttachmentOptions,
  owner: boolean,
  plugin: SessionPlugin,
): {
  host: HostEnvironment;
  flags: CliFlags;
  token: string;
  daemonStateDir?: string;
  hostedLease?: HostedConnectionLease;
  /** A proxy front keeps the connection's lease scope, so its commands carry the lease. */
  proxyFront: boolean;
} {
  const { location, session } = options;
  const { record, state: scope } = readOwnedGeneration(location, session.generation, owner);
  const attachment = resolveCloudAttachment(location, session);
  // Every transport and lease policy below runs on the saved target: a command can confirm it,
  // never replace it, so its inventory and device reads stay on the booked target.
  const target = attachmentTarget(attachment, scope);
  requireConnectionTarget(options.flags, target);
  const flags: CliFlags = { ...options.flags, target };
  const env = { ...options.host.env };
  delete env.AGENT_DEVICE_DAEMON_BASE_URL;
  delete env.AGENT_DEVICE_DAEMON_AUTH_TOKEN;
  delete env.AGENT_DEVICE_DAEMON_TRANSPORT;
  delete env.AGENT_DEVICE_DAEMON_SERVER_MODE;
  const proxyFront =
    attachment.kind === 'agent-device-daemon' && attachment.leasing === 'proxy-front';
  // A proxy front committed before connect named its lease keeps the lease the front issued.
  const namesLease =
    attachment.kind !== 'agent-device-daemon' || (proxyFront && (owner || !!record.hostedLeaseId));
  const hostedLease = namesLease
    ? hostedLeaseFor(location, session.generation, record, owner)
    : undefined;
  if (attachment.kind === 'plugin') {
    inspectSavedPluginAttachment(plugin, attachment, session, scope.platform);
    delete env.AGENT_DEVICE_CLOUD_API_KEY;
    delete env.AGENT_DEVICE_CLOUD_API_KEY_ORIGIN;
    // The attached daemon holds no account credential of the provider, only the attachment.
    for (const name of plugin.credentialVariables) delete env[name];
    return {
      host: {
        ...options.host,
        env: {
          ...env,
          AGENT_DEVICE_HOSTED_ATTACHMENT: JSON.stringify({
            ...location,
            generation: session.generation,
            keepsIdleDevice: plugin.support.keepsIdleDevice === true,
          } satisfies HostedDaemonLaunch),
        },
      },
      flags: {
        ...flags,
        daemonBaseUrl: undefined,
        daemonAuthToken: undefined,
        daemonTransport: 'auto',
        daemonServerMode: undefined,
      },
      token: attachment.token,
      daemonStateDir: hostedPluginDaemonDir(location, session),
      hostedLease,
      proxyFront: false,
    };
  }
  return {
    host: { ...options.host, env },
    token: attachment.daemonAuthToken,
    proxyFront,
    hostedLease,
    flags: {
      ...flags,
      ...probedDeviceSelector(flags, record.target),
      remoteConfig: undefined,
      daemonBaseUrl: attachment.daemonBaseUrl,
      daemonAuthToken: attachment.daemonAuthToken,
      daemonTransport: 'http',
      // A proxy front keeps the lease scope its connection holds, so every command names the lease.
      tenant: proxyFront ? (scope.tenant ?? flags.tenant) : undefined,
      runId: proxyFront ? (scope.runId ?? flags.runId) : undefined,
      sessionIsolation: undefined,
      leaseId: proxyFront ? scope.leaseId : undefined,
      leaseBackend: proxyFront ? scope.leaseBackend : undefined,
    },
  };
}

/** The target the hosted session was saved with: a daemon attachment's own, else the connection's. */
function attachmentTarget(
  attachment: CloudAttachment,
  scope: { target?: DeviceTarget },
): DeviceTarget {
  return (
    (attachment.kind === 'agent-device-daemon' ? attachment.target : undefined) ??
    scope.target ??
    'mobile'
  );
}

/** The device the readiness check answered from, unless the command names a device itself. */
function probedDeviceSelector(
  flags: CliFlags,
  target: CloudConnectionRecord['target'],
): Partial<CliFlags> {
  if (!target || flags.device || flags.udid || flags.serial) return {};
  return target.platform === 'ios' ? { udid: target.id } : { serial: target.id };
}

/** The lease id this generation names, saved before any allocation can use it. */
function hostedLeaseFor(
  location: ConnectionLocation,
  generation: string,
  record: CloudConnectionRecord,
  owner: boolean,
): HostedConnectionLease {
  const id = record.hostedLeaseId ?? randomBytes(16).toString('hex');
  if (record.hostedLeaseId === undefined)
    writeCloudConnection(location, { ...record, hostedLeaseId: id });
  return {
    id,
    replaceSettled: (settled) =>
      owner
        ? Promise.resolve(replaceHostedLeaseIdLocked(location, generation, settled, true))
        : replaceHostedLeaseId(location, generation, settled),
  };
}

async function replaceHostedLeaseId(
  location: ConnectionLocation,
  generation: string,
  settledId: string,
): Promise<string> {
  return await withCloudConnectionOwner(location, generation, () =>
    replaceHostedLeaseIdLocked(location, generation, settledId, false),
  );
}

function replaceHostedLeaseIdLocked(
  location: ConnectionLocation,
  generation: string,
  settledId: string,
  owner: boolean,
): string {
  const { record } = readOwnedGeneration(location, generation, owner);
  const currentId = record.hostedLeaseId;
  if (!currentId) throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.changed.reason);
  if (currentId !== settledId) return currentId;
  const hostedLeaseId = randomBytes(16).toString('hex');
  writeCloudConnection(location, { ...record, hostedLeaseId });
  return hostedLeaseId;
}

export function bindHostedDaemon(host: HostEnvironment, daemonStateDir: string) {
  const refuse = () => cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.changed.reason);
  let launch: Partial<HostedDaemonLaunch> | null;
  try {
    launch = JSON.parse(host.env.AGENT_DEVICE_HOSTED_ATTACHMENT ?? 'null');
  } catch {
    throw refuse();
  }
  const { stateDir, session, generation } = launch ?? {};
  if (
    typeof stateDir !== 'string' ||
    typeof session !== 'string' ||
    typeof generation !== 'string' ||
    hostedPluginDaemonDir({ stateDir, session }, { generation }) !== daemonStateDir
  )
    throw refuse();
  const location = { stateDir, session };
  // The connect owner starts this daemon for the staged generation before it commits.
  const {
    record,
    state: scope,
    binding,
  } = readCurrentCloudConnection(location, generation, 'staged');
  if (
    !record.hostedLeaseId ||
    !scope.leaseBackend ||
    binding.plugin === undefined ||
    !isCloudPlatform(scope.platform)
  )
    throw refuse();
  const attachment = resolveCloudAttachment(location, binding);
  if (attachment.kind !== 'plugin') throw refuse();
  const input = attachmentInput(attachment, { ...binding, platform: scope.platform });
  const assertCurrent = () => {
    const current = readCurrentCloudConnection(location, generation, 'staged').record.hostedLeaseId;
    if (!current) throw refuse();
    // No request reaches the provider once the scoped credential expired.
    if (Date.parse(input.expiresAt) <= Date.now()) throw attachmentTokenExpired();
    return current;
  };
  assertCurrent();
  const hostedAttachment: HostedPluginAttachment = { plugin: attachment.plugin, input };
  return {
    host: { ...host, env: { ...host.env, AGENT_DEVICE_HOSTED_ATTACHMENT: undefined } },
    hostedAttachment,
    // Core capped the credential at the booking deadline, so the lease never outlives the booking.
    leaseEndsAt: launch?.keepsIdleDevice === true ? Date.parse(input.expiresAt) : undefined,
    endsAt: Date.parse(bookingDeadline(record, binding)),
    assertCurrent,
    session,
    generation,
    lease: {
      leaseId: record.hostedLeaseId,
      tenantId: scope.tenant,
      runId: scope.runId,
      backend: scope.leaseBackend,
      leaseProvider: scope.leaseProvider,
      deviceKey: scope.deviceKey,
      clientId: scope.clientId,
    },
  };
}

function attachmentTokenExpired(): AppError {
  return new AppError('COMMAND_FAILED', 'The cloud session credential expired.', {
    reason: CLOUD_ATTACHMENT_REASONS.tokenRejected.reason,
    hint: 'Run agent-device connect again with the same options to renew it.',
  });
}

export async function protectConnectionTransport(
  context: {
    command: string;
    effectiveFlags: Pick<CliFlags, 'daemonAuthToken'>;
    cloudSession?: CloudSessionBinding;
    cloudAttachmentToken?: string;
    claimedConnection?: RemoteConnectionState | null;
    daemonPaths: { baseDir: string };
  },
  transport: DaemonTransport,
): Promise<DaemonTransport> {
  const token = context.cloudAttachmentToken ?? context.effectiveFlags.daemonAuthToken;
  if (!token || (!context.cloudSession && !isLegacyDisconnect(context))) return transport;
  const { containsCloudCredential } = await import('../cloud-response.ts');
  const { normalizeError } = await import('@agent-device/kernel/errors');
  const safe = (value: unknown) => !containsCloudCredential(value, [token]);
  const rejectEcho = () =>
    new AppError('COMMAND_FAILED', 'The hosted daemon returned an invalid response.');
  return async (request, options) => {
    const onProgress = options?.onProgress;
    const response = await transport(request, {
      ...options,
      skipRemoteDiagnostics: true,
      onProgress:
        onProgress &&
        ((event) => {
          if (safe(event)) onProgress(event);
        }),
    }).catch((error: unknown) => {
      if (!safe(normalizeError(error))) throw rejectEcho();
      throw error;
    });
    if (!safe(response)) throw rejectEcho();
    return response;
  };
}

function isLegacyDisconnect(context: Parameters<typeof protectConnectionTransport>[0]): boolean {
  return (
    context.command === 'disconnect' &&
    isLegacyCloudProfile(context.daemonPaths.baseDir, context.claimedConnection?.remoteConfigPath)
  );
}
