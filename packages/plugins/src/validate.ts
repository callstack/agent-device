import type { RegisteredPlatformSetup } from './platform.ts';
import type { MacOsPlatformLeafRegistration } from '@agent-device/contracts/macos-platform-leaf';
import { isPlatform, type Platform } from '@agent-device/kernel/device-identity';
import { NATIVE_REPLAY_BACKEND } from '@agent-device/contracts/replay-execution';
import type {
  HarmonyPlatformOperations,
  LinuxPlatformOperations,
  VegaPlatformOperations,
  WebPlatformOperations,
} from '@agent-device/contracts/platform-plugin';
import type { ReplayExecution } from '@agent-device/contracts/replay-execution';
import type { ReplayBackend } from '@agent-device/contracts/replay-backend';
import type { ReplayBackendSetup, ReplayExecutionSetup } from './replay-backend.ts';
import { AppError } from '@agent-device/kernel/errors';
import { isRecord } from '@agent-device/kernel/record';
import type { ConnectionProviderCapabilities } from '@agent-device/contracts/remote';
import type { ProviderDeviceRuntime } from '@agent-device/contracts/device';
import type { PlatformRuntimeProviderModule } from '@agent-device/contracts/platform-runtime-operations';
import {
  PLUGIN_API_VERSION,
  PLUGIN_REASONS,
  ROUTING_PROVIDER_IDENTITIES,
  type Contribution,
  type DeviceProviderContribution,
} from './contract.ts';

const ENVIRONMENT_VARIABLE = /^[A-Z_][A-Z0-9_]*$/;

/** The id shape every claim space admits: a lowercase label such as `browserstack` or `maestro`. */
const CLAIM_ID = /^[a-z][a-z0-9-]*$/;

/** The claim space one contribution kind owns. */
export type ClaimKind = 'provider' | 'platform' | 'replay-backend' | 'replay-execution';

/**
 * One claim: its kind's space, the id this plugin holds in it, and the leaf part where the space has
 * one. The `platform` space narrows an Apple family claim to one Apple OS, so a managed package can
 * own macOS desktop mechanics while the bundled Apple owner keeps the family claim. No other space
 * narrows, and an id without a leaf claims the whole id.
 */
export type PluggedClaim = Readonly<{ kind: ClaimKind; id: string; appleOs?: PlatformClaimLeaf }>;

/** How a claim's space names it in the inventory and in a cleanup outcome. */
export type ClaimIdentity = Readonly<
  | { provider: string; appleOs?: never }
  | { backend: string; appleOs?: never }
  | { platform: string; appleOs?: PlatformClaimLeaf }
>;

/**
 * The leaf part a `platform` claim key may carry: the one Apple OS the bundled Apple owner
 * delegates to an installed package. iOS and tvOS stay with the owner, so they are not leaves.
 */
export type PlatformClaimLeaf = 'macos';
type ClaimLeaf = PlatformClaimLeaf;

/**
 * The leaf a platform claim narrows to. Only `apple` narrows, and only to macOS, so this answers no
 * leaf for another family or for any other value.
 */
function readClaimLeaf(value: unknown, family: string): ClaimLeaf | undefined {
  return family === 'apple' && value === 'macos' ? value : undefined;
}

/**
 * The leaf one claim declares under `field`, refusing a declaration the id cannot narrow instead of
 * silently widening it to the whole family.
 */
function requireClaimLeaf(
  field: string | undefined,
  source: Record<string, unknown>,
  id: string,
): ClaimLeaf | undefined {
  return field === undefined ? undefined : requireDeclaredLeaf(source[field], field, id);
}

/**
 * The leaf one declared value names, refusing it the same way whichever reader reached it: a leaf
 * that is present but cannot narrow its id would widen the claim to the whole id, which is a
 * declaration no claim space admits.
 */
function requireDeclaredLeaf(declared: unknown, field: string, id: string): ClaimLeaf | undefined {
  if (declared === undefined) return undefined;
  const leaf = readClaimLeaf(declared, id);
  if (leaf === undefined) {
    throw invalidPlugin(`A platform claim narrows only apple to macos with ${field}: ${id}`);
  }
  return leaf;
}

/** Deterministic order for reading a package's static claims and for claim spaces. */
const CLAIM_KINDS: { readonly [Kind in ClaimKind]: ClaimKindSpec<Kind> } = {
  provider: {
    metadataField: 'provider',
    contributionIdField: 'provider',
    rejectId: (id) =>
      ROUTING_PROVIDER_IDENTITIES.includes(id)
        ? {
            reason: PLUGIN_REASONS.reservedProvider.reason,
            message: `Provider id is reserved for routing: ${id}`,
          }
        : undefined,
    duplicateReason: PLUGIN_REASONS.duplicateProvider.reason,
    identityFor: (id) => ({ provider: id }),
    readMetadata: (value) => readableClaimId(value, 'provider'),
    readContribution: (value) => ({ kind: 'provider', id: readProviderContribution(value) }),
    validateSetup: () => undefined,
  },
  platform: {
    metadataField: 'platform',
    contributionIdField: 'family',
    leafField: 'appleOs',
    rejectId: (id) =>
      isPlatform(id)
        ? undefined
        : {
            reason: PLUGIN_REASONS.invalidPlugin.reason,
            message: `Unknown platform family: ${id}`,
          },
    duplicateReason: PLUGIN_REASONS.duplicatePlatform.reason,
    identityFor: (id, appleOs) => ({
      platform: id,
      ...(appleOs === undefined ? {} : { appleOs }),
    }),
    readMetadata: (value) => readableClaimId(value, 'platform'),
    readLeaf: (declaredLeaf, id) => requireDeclaredLeaf(declaredLeaf, 'appleOs', id),
    readContribution: (value) => {
      const id = readableClaimId(value.family, 'family');
      if (typeof value.setup !== 'function') {
        throw invalidPlugin('A platform contribution must provide setup(host)');
      }
      const appleOs = requireClaimLeaf(CLAIM_KINDS.platform.leafField, value, id);
      return { kind: 'platform', id, ...(appleOs === undefined ? {} : { appleOs }) };
    },
    validateSetup: validatePlatformSetup,
  },
  'replay-backend': {
    metadataField: 'replayBackend',
    contributionIdField: 'backend',
    rejectId: (id) =>
      id === NATIVE_REPLAY_BACKEND
        ? {
            reason: PLUGIN_REASONS.reservedReplayBackend.reason,
            message: `Replay backend id is reserved for native execution: ${id}`,
          }
        : undefined,
    readLegacyClaim: (value) =>
      value.kind === 'replay-backend' &&
      isClaimId(value.backend) &&
      value.backend !== NATIVE_REPLAY_BACKEND
        ? value.backend
        : undefined,
    duplicateReason: PLUGIN_REASONS.duplicateReplayBackend.reason,
    identityFor: (id) => ({ backend: id }),
    readMetadata: (value) => readableClaimId(value, 'replayBackend'),
    readContribution: (value) => {
      if (!isClaimId(value.backend)) {
        throw invalidPlugin('A replay-backend contribution must declare a backend id');
      }
      if (typeof value.setup !== 'function') {
        throw invalidPlugin('A replay-backend contribution must provide setup(host)');
      }
      return { kind: 'replay-backend', id: value.backend };
    },
    validateSetup: validateReplayBackendSetup,
  },
  'replay-execution': {
    metadataField: 'replayExecution',
    contributionIdField: 'id',
    duplicateReason: PLUGIN_REASONS.duplicateReplayExecution.reason,
    readNamedId: (value) => (value === true ? NATIVE_REPLAY_BACKEND : namedId(value)),
    readLegacyClaim: (value) =>
      value.kind === 'replay-backend' && value.backend === NATIVE_REPLAY_BACKEND
        ? NATIVE_REPLAY_BACKEND
        : undefined,
    identityFor: (id) => ({ backend: id }),
    readMetadata: (value) => {
      // One spelling for this claim: the id itself belongs to the kind, not to the package.
      if (value !== true) throw invalidPlugin('Plugin metadata replayExecution must be true');
      return NATIVE_REPLAY_BACKEND;
    },
    readContribution: (value) => {
      if (value.id !== NATIVE_REPLAY_BACKEND) {
        throw invalidPlugin(
          `A replay-execution contribution must declare id ${NATIVE_REPLAY_BACKEND}`,
        );
      }
      if (typeof value.setup !== 'function') {
        throw invalidPlugin('A replay-execution contribution must provide setup(host)');
      }
      return { kind: 'replay-execution', id: NATIVE_REPLAY_BACKEND };
    },
    validateSetup: validateReplayExecutionSetup,
  },
};

/**
 * One claim kind's whole contract: the metadata field that spells its id, how each source reads that
 * id, what its space reserves, what a lost duplicate race reports, and the setup shape it answers.
 * A new kind is one entry here plus its contribution type.
 */
type ClaimSetup = {
  provider: undefined;
  platform: RegisteredPlatformSetup | MacOsPlatformLeafRegistration;
  'replay-backend': ReplayBackendSetup;
  'replay-execution': ReplayExecutionSetup;
};

type ClaimKindSpec<Kind extends ClaimKind = ClaimKind> = Readonly<{
  /** The `agent-device` package.json field that spells this kind's id. */
  metadataField: string;
  /** The contribution field that spells this kind's id. */
  contributionIdField: string;
  /**
   * The one field this space's claim reads for its leaf part, in the package manifest and in the
   * contribution. Only the `platform` space declares it, and only an `apple` id has a leaf to name.
   */
  leafField?: string;
  /** Ids no plugin may claim in this space. */
  rejectId?(id: string): { reason: string; message: string } | undefined;
  /** What a claim that loses this space's duplicate race reports. */
  duplicateReason: string;
  /** How this space names the claim in the inventory and in cleanup outcomes. */
  identityFor(id: string, leaf?: ClaimLeaf): ClaimIdentity;
  /** Reads the id out of the `agent-device` field. */
  readMetadata(value: unknown): string;
  /**
   * Reads the leaf part this space's claim declares, refusing a declared leaf the id cannot narrow:
   * answering no leaf would silently widen the claim to the whole id. Only the `platform` space
   * declares a leaf, and only an `apple` id has one to name.
   */
  readLeaf?(declaredLeaf: unknown, id: string): ClaimLeaf | undefined;
  /** Validates one contribution of this kind and answers its claim. */
  readContribution(value: Record<string, unknown>): PluggedClaim;
  /** Reads the name of a malformed contribution for failure reporting. */
  readNamedId?(value: unknown): string | undefined;
  /** Reads the identity of a refused legacy contribution. */
  readLegacyClaim?(value: Record<string, unknown>): string | undefined;
  /** Checks what setup returned before the registry keeps the claim, for a leaf or a whole id. */
  validateSetup(value: unknown, id: string, leaf?: ClaimLeaf): ClaimSetup[Kind];
}>;

/** The claim spaces, in the order a package's static claims are read and compared. */
const CLAIM_KIND_ORDER = Object.keys(CLAIM_KINDS) as readonly ClaimKind[];

/**
 * The one validation of what a plugin factory returned, whichever source produced it: the whole
 * declaration is validated before any of its claims is published.
 */
export function validateAgentDevicePlugin(
  value: unknown,
): readonly (PluggedClaim & { contribution: Contribution })[] {
  if (!isRecord(value)) throw invalidPlugin('Plugin factory must return a plugin object');
  if (value.apiVersion !== PLUGIN_API_VERSION) throw incompatiblePluginApi(value.apiVersion);
  if (!Array.isArray(value.contributes) || value.contributes.length === 0) {
    throw invalidPlugin('Plugin must declare a nonempty contributes list');
  }
  const keys = new Set<string>();
  const claims = [];
  for (const contribution of value.contributes as readonly unknown[]) {
    const claim = claimOfContribution(contribution);
    assertClaimAvailable(claim);
    const key = claimKeyOf(claim);
    if (keys.has(key)) {
      throw invalidPlugin(`Plugin declares the same claim twice: ${key}`);
    }
    keys.add(key);
    claims.push({ ...claim, contribution: contribution as Contribution });
  }
  return claims;
}

/** The claim a contribution names, after validating the contribution's own shape. */
function claimOfContribution(value: unknown): PluggedClaim {
  if (!isRecord(value)) throw invalidPlugin('Each contribution must be an object');
  const spec = claimKindSpecOf(value.kind);
  if (spec === undefined) throw invalidPlugin(`Unknown contribution kind: ${String(value.kind)}`);
  return spec.readContribution(value);
}

/** One claim as the store's declared claims and the registry compare them: `kind:id`, leaf last. */
export function claimKeyOf(claim: PluggedClaim): string {
  return `${claim.kind}:${claim.id}${claim.appleOs === undefined ? '' : `:${claim.appleOs}`}`;
}

/** Why a claim cannot be held at all: a reserved id belongs to the host, not to a package. */
export function reservedClaimError(claim: PluggedClaim): AppError | undefined {
  const spec = CLAIM_KINDS[claim.kind];
  const rejection = spec.rejectId?.(claim.id);
  if (rejection) {
    return new AppError('INVALID_ARGS', rejection.message, {
      reason: rejection.reason,
      ...spec.identityFor(claim.id, claim.appleOs),
    });
  }
  return undefined;
}

/** Whether anything may still claim this id: a reserved id belongs to the host, not to a package. */
function assertClaimAvailable(claim: PluggedClaim): void {
  const reserved = reservedClaimError(claim);
  if (reserved !== undefined) throw reserved;
}

/**
 * The claims a returned value already names, read through the same table without validating the rest
 * of it. Only a slot that failed before its claims were readable uses this, so the inventory and the
 * plugin that selected it can still say what it was meant to provide. A leaf an id cannot narrow is
 * refused here exactly as the validating readers refuse it: answering no leaf would widen the claim to
 * the whole id, and a widened claim would deny that id to a package that really holds it.
 */
export function readableClaimsOfValue(value: unknown): readonly PluggedClaim[] {
  if (!isRecord(value)) return [];
  return CLAIM_KIND_ORDER.flatMap((kind) => {
    const spec = CLAIM_KINDS[kind];
    const readNamedId = spec.readNamedId ?? namedId;
    const declared = readNamedId(value[spec.metadataField]);
    const legacy = spec.readLegacyClaim?.(value);
    const named = (id: string): PluggedClaim => {
      const appleOs = spec.readLeaf?.(value[spec.leafField ?? ''], id);
      return appleOs === undefined ? { kind, id } : { kind, id, appleOs };
    };
    if (declared !== undefined) return [named(declared)];
    const fromContributions = namedContributionClaims(value.contributes, kind);
    return legacy === undefined ? fromContributions : [{ kind, id: legacy }, ...fromContributions];
  });
}

function namedContributionClaims(contributions: unknown, kind: ClaimKind): readonly PluggedClaim[] {
  if (!Array.isArray(contributions)) return [];
  const { contributionIdField, leafField, readNamedId = namedId, readLeaf } = CLAIM_KINDS[kind];
  return contributions.flatMap((contribution) => {
    if (!isRecord(contribution) || contribution.kind !== kind) return [];
    const id = readNamedId(contribution[contributionIdField]);
    if (id === undefined) return [];
    const declaredLeaf = leafField === undefined ? undefined : contribution[leafField];
    const appleOs = readLeaf?.(declaredLeaf, id);
    return [appleOs === undefined ? { kind, id } : { kind, id, appleOs }];
  });
}

function namedId(value: unknown): string | undefined {
  return isClaimId(value) ? value : undefined;
}

/** What the registry records when a later candidate loses this claim to the first one. */
export function duplicateClaimError(claim: PluggedClaim): AppError {
  const spec = CLAIM_KINDS[claim.kind];
  return new AppError('INVALID_ARGS', `Duplicate ${claim.kind} claim: ${claim.id}`, {
    reason: spec.duplicateReason,
    ...spec.identityFor(claim.id, claim.appleOs),
  });
}

/** How a claim's space names it: `provider`, `backend`, or `platform` with its leaf. */
export function identityOfClaim(claim: PluggedClaim): ClaimIdentity {
  const spec = CLAIM_KINDS[claim.kind];
  return spec.identityFor(claim.id, claim.appleOs);
}

/** Checks a setup result against the kind that asked for it. */
export function validateClaimSetup<Kind extends ClaimKind>(
  claim: PluggedClaim & { kind: Kind },
  value: unknown,
): ClaimSetup[Kind] {
  return CLAIM_KINDS[claim.kind].validateSetup(value, claim.id, claim.appleOs);
}

/**
 * The claims a plugin package's `agent-device` metadata declares, in kind order: the contract version
 * plus each static claim id, read through its own kind. Read before any import; after the factory
 * runs, its returned claims must equal these, in any order.
 */
export function readPluginPackageClaims(field: unknown): readonly PluggedClaim[] {
  if (!isRecord(field) || field.apiVersion !== PLUGIN_API_VERSION) {
    throw incompatiblePackageApi(field);
  }
  const claims: PluggedClaim[] = [];
  for (const kind of CLAIM_KIND_ORDER) {
    const spec = CLAIM_KINDS[kind];
    const declared = field[spec.metadataField];
    if (declared === undefined) continue;
    const id = spec.readMetadata(declared);
    const appleOs = requireClaimLeaf(spec.leafField, field, id);
    const claim: PluggedClaim = appleOs === undefined ? { kind, id } : { kind, id, appleOs };
    assertClaimAvailable(claim);
    claims.push(claim);
  }
  return claims;
}

function validatePlatformSetup(
  value: unknown,
  family: string,
  leaf?: ClaimLeaf,
): RegisteredPlatformSetup | MacOsPlatformLeafRegistration {
  if (leaf !== undefined) {
    assertPlatformLeafSetup(value, family, leaf);
    return value;
  }
  assertPlatformSetup(value, family);
  return value;
}

/** A leaf registers no family modules: the family's owner calls the operations it binds. */
function assertPlatformLeafSetup(
  value: unknown,
  family: string,
  leaf: ClaimLeaf,
): asserts value is MacOsPlatformLeafRegistration {
  if (
    !isRecord(value) ||
    value.family !== family ||
    value.appleOs !== leaf ||
    typeof value.bind !== 'function'
  ) {
    throw invalidPlugin(`Platform leaf setup must supply bind(tools): ${family}:${leaf}`);
  }
}

function assertPlatformSetup(
  value: unknown,
  family: string,
): asserts value is RegisteredPlatformSetup {
  if (
    !isRecord(value) ||
    value.family !== family ||
    !isRecord(value.inventoryModule) ||
    value.inventoryModule.family !== family ||
    typeof value.inventoryModule.loadInventory !== 'function' ||
    !isRecord(value.runtimeModule) ||
    value.runtimeModule.family !== family ||
    typeof value.runtimeModule.loadRuntime !== 'function' ||
    typeof value.createInteractor !== 'function'
  ) {
    throw invalidPlugin(`Platform setup must supply matching family modules: ${family}`);
  }
  if (isPlatform(family)) PLATFORM_SETUP_CHECKS[family]?.(value);
}

const WEB_OPERATIONS: Record<keyof WebPlatformOperations, true> = {
  setup: true,
  doctor: true,
  cleanupOrphans: true,
  browserLifecycleCheck: true,
  createProvider: true,
  resolveRequestProvider: true,
};

const VEGA_OPERATIONS: Record<keyof VegaPlatformOperations, true> = {
  toolchainCheck: true,
};

const HARMONY_OPERATIONS: Record<keyof HarmonyPlatformOperations, true> = {
  toolchainCheck: true,
};

const LINUX_OPERATIONS: Record<keyof LinuxPlatformOperations, true> = {
  toolchainCheck: true,
};

const PLATFORM_SETUP_CHECKS: Partial<Record<Platform, (value: Record<string, unknown>) => void>> = {
  web(value) {
    const operations = value.operations;
    if (
      typeof value.withRequestProvider !== 'function' ||
      !isRecord(operations) ||
      Object.keys(WEB_OPERATIONS).some((operation) => typeof operations[operation] !== 'function')
    ) {
      throw invalidPlugin('Web platform setup must supply request scoping and web operations');
    }
  },
  vega(value) {
    const operations = value.operations;
    if (
      typeof value.withRequestProvider !== 'function' ||
      !isRecord(operations) ||
      Object.keys(VEGA_OPERATIONS).some((operation) => typeof operations[operation] !== 'function')
    ) {
      throw invalidPlugin('Vega platform setup must supply request scoping and Vega operations');
    }
  },
  harmonyos(value) {
    const operations = value.operations;
    if (
      !isRecord(operations) ||
      Object.keys(HARMONY_OPERATIONS).some(
        (operation) => typeof operations[operation] !== 'function',
      )
    ) {
      throw invalidPlugin('HarmonyOS platform setup must supply HarmonyOS operations');
    }
  },
  linux(value) {
    const operations = value.operations;
    if (
      !isRecord(operations) ||
      Object.keys(LINUX_OPERATIONS).some((operation) => typeof operations[operation] !== 'function')
    ) {
      throw invalidPlugin('Linux platform setup must supply Linux operations');
    }
  },
};

function isClaimId(value: unknown): value is string {
  return typeof value === 'string' && CLAIM_ID.test(value);
}

function claimKindSpecOf(kind: unknown): ClaimKindSpec | undefined {
  return CLAIM_KIND_ORDER.includes(kind as ClaimKind) ? CLAIM_KINDS[kind as ClaimKind] : undefined;
}

function readableClaimId(value: unknown, field: string): string {
  if (!isClaimId(value)) {
    throw new AppError('INVALID_ARGS', `Plugin metadata ${field} must be a lowercase id`, {
      reason: PLUGIN_REASONS.invalidPlugin.reason,
    });
  }
  return value;
}

/**
 * A plugin object on another contract version gets the typed incompatibility, without a shim.
 */
function incompatiblePluginApi(declared: unknown): AppError {
  return new AppError('INVALID_ARGS', 'Plugin does not declare a compatible contract version', {
    reason: PLUGIN_REASONS.incompatiblePluginApi.reason,
    apiVersion: PLUGIN_API_VERSION,
    ...(declared !== undefined ? { declaredApiVersion: declared } : {}),
    hint: incompatibleApiHint('plugin', declared),
  });
}

/**
 * A package whose `agent-device` field is missing, or names another version, gets the same reason.
 */
function incompatiblePackageApi(field: unknown): AppError {
  const declared = isRecord(field) ? field.apiVersion : undefined;
  return new AppError(
    'INVALID_ARGS',
    'Plugin package does not declare a compatible contract version',
    {
      reason: PLUGIN_REASONS.incompatiblePluginApi.reason,
      apiVersion: PLUGIN_API_VERSION,
      ...(declared !== undefined ? { declaredApiVersion: declared } : {}),
      hint: incompatibleApiHint('package', declared),
    },
  );
}

/**
 * The hint names what this host saw, so the author of a version 3 package that lost its
 * `agent-device` field is told to add the field rather than to look for another release.
 */
function incompatibleApiHint(source: 'plugin' | 'package', declared: unknown): string {
  const seen =
    declared !== undefined
      ? `declares apiVersion ${String(declared)}, which this host does not support`
      : source === 'package'
        ? 'has no "agent-device" package.json field with an apiVersion'
        : 'returns no apiVersion';
  const named = source === 'package' ? 'The plugin package' : 'The plugin';
  return (
    `${named} ${seen}. This host speaks plugin contract apiVersion ${PLUGIN_API_VERSION} with no` +
    ` compatibility shim: install a release built for apiVersion ${PLUGIN_API_VERSION}, or add the` +
    ` "agent-device" field with "apiVersion": ${PLUGIN_API_VERSION} and the package's claim ids.`
  );
}

function readProviderContribution(value: Record<string, unknown>): string {
  if (!isClaimId(value.provider)) {
    throw invalidPlugin('Plugin provider must be a lowercase id such as "example"');
  }
  const provider = value.provider;
  if (
    value.build !== undefined &&
    !(isRecord(value.build) && typeof value.build.run === 'function')
  )
    throw invalidPlugin('Plugin build must provide run(request, context)');
  if (value.setup === undefined && value.build !== undefined) assertBuildOnly(value);
  else assertDeviceProvider(value);
  return provider;
}

const DEVICE_PROVIDER_FIELDS = [
  'credentials',
  'connection',
  'hostedAttachment',
] as const satisfies readonly (keyof DeviceProviderContribution)[];

function assertBuildOnly(value: Record<string, unknown>): void {
  const declared = DEVICE_PROVIDER_FIELDS.filter((field) => value[field] !== undefined);
  if (declared.length > 0) {
    throw invalidPlugin(
      `Plugin without setup(host) offers builds only and must not declare ${declared.join(', ')}`,
    );
  }
}

function assertDeviceProvider(value: Record<string, unknown>): void {
  assertCredentials(value.credentials);
  if (value.connection !== undefined) assertConnection(value.connection);
  if (value.hostedAttachment !== undefined) assertHostedAttachment(value.hostedAttachment);
  if (typeof value.setup !== 'function')
    throw invalidPlugin('Plugin must provide setup(host), or build.run to offer builds only');
}

function assertHostedAttachment(attachment: unknown): void {
  if (
    !isRecord(attachment) ||
    typeof attachment.inspect !== 'function' ||
    typeof attachment.bind !== 'function' ||
    (attachment.attachMode !== undefined && attachment.attachMode !== 'direct') ||
    // A later contract can name platforms that this core does not know.
    (attachment.platforms !== undefined &&
      !(
        Array.isArray(attachment.platforms) &&
        attachment.platforms.every((platform) => typeof platform === 'string')
      ))
  ) {
    throw invalidPlugin(
      'Plugin hostedAttachment must provide inspect and bind, attachMode may only be "direct", and platforms must be an array of names',
    );
  }
}

function assertCredentials(credentials: unknown): void {
  if (!isRecord(credentials) || !Array.isArray(credentials.variables)) {
    throw invalidPlugin('Plugin credentials must declare variables');
  }
  assertCredentialVariables(credentials.variables);
  if (credentials.byBackend === undefined) return;
  if (!isRecord(credentials.byBackend)) {
    throw invalidPlugin('Plugin credentials byBackend must map a lease backend to variables');
  }
  for (const names of Object.values(credentials.byBackend)) {
    if (!Array.isArray(names)) {
      throw invalidPlugin('Plugin credentials byBackend must map a lease backend to variables');
    }
    assertCredentialVariables(names);
  }
}

function assertCredentialVariables(variables: unknown): void {
  if (
    !Array.isArray(variables) ||
    !variables.every((name) => typeof name === 'string' && ENVIRONMENT_VARIABLE.test(name))
  ) {
    throw invalidPlugin('Plugin credential variables must list environment variable names');
  }
}

function assertConnection(connection: unknown): void {
  if (
    !isRecord(connection) ||
    connection.capabilities === undefined ||
    (connection.profileFacts !== undefined && typeof connection.profileFacts !== 'function') ||
    typeof connection.resolve !== 'function' ||
    typeof connection.verify !== 'function'
  ) {
    throw invalidPlugin('Plugin connection must provide capabilities, resolve and verify');
  }
  assertLocalConnectionCapabilities(connection.capabilities as ConnectionProviderCapabilities);
}

function assertLocalConnectionCapabilities(policy: ConnectionProviderCapabilities): void {
  if (
    !policy ||
    typeof policy !== 'object' ||
    policy.leaseKind !== 'direct-device-provider' ||
    [
      'requiresAppAttachment',
      'requiresRemoteDaemon',
      'supportsArtifacts',
      'supportsDeferredAppSelection',
      'supportsDirectPortReverse',
      'usesCloudWebDriverLease',
    ].some((key) => typeof policy[key as keyof ConnectionProviderCapabilities] !== 'boolean') ||
    (policy.holdsCloudDevice !== undefined && typeof policy.holdsCloudDevice !== 'boolean') ||
    (policy.forgetsEndedConnectionLease !== undefined &&
      typeof policy.forgetsEndedConnectionLease !== 'boolean') ||
    policy.requiresRemoteDaemon
  ) {
    throw invalidPlugin('Plugin connection must declare local provider capabilities');
  }
}

/** The runtime a plugin built must answer to the provider id it registered. */
export function assertProviderRuntime(
  provider: string,
  runtime: ProviderDeviceRuntime | undefined,
  platformModule: PlatformRuntimeProviderModule | undefined,
): void {
  const owner = platformModule?.owner;
  if (
    runtime?.provider !== provider ||
    typeof runtime.shutdown !== 'function' ||
    !hasProviderFacets(runtime) ||
    owner?.kind !== 'provider-runtime' ||
    owner.provider !== provider ||
    typeof owner.instance !== 'string' ||
    owner.instance.trim().length === 0 ||
    typeof platformModule?.loadRuntime !== 'function'
  ) {
    throw invalidPlugin(`Plugin runtime owner does not match its provider: ${provider}`);
  }
  const principal = runtime.rentalRecoveryPrincipal;
  if (principal !== undefined && (typeof principal !== 'string' || principal.trim().length === 0))
    throw invalidPlugin(
      `Provider rental recovery principal must be a nonempty string: ${provider}`,
    );
}

function hasProviderFacets(runtime: ProviderDeviceRuntime): boolean {
  return (
    runtime.leaseLifecycle !== null &&
    typeof runtime.leaseLifecycle === 'object' &&
    (['ownsDevice', 'getInteractor', 'deviceInventoryProvider'] as const).every(
      (method) => typeof runtime[method] === 'function',
    )
  );
}

export function invalidPlugin(message: string): AppError {
  return new AppError('INVALID_ARGS', message, { reason: PLUGIN_REASONS.invalidPlugin.reason });
}

/** A format backend's setup must provide the lazy backend factory and nothing else. */
export function validateReplayBackendSetup(value: unknown): ReplayBackendSetup {
  if (
    !isRecord(value) ||
    (value.dispose !== undefined && typeof value.dispose !== 'function') ||
    value.execution !== undefined ||
    !isRecord(value.replayBackend) ||
    typeof value.replayBackend.create !== 'function'
  ) {
    throw invalidPlugin('Format backend setup must provide replayBackend.create(host)');
  }
  return value as ReplayBackendSetup;
}

/** Native execution's setup must provide the lazy execution factory and nothing else. */
export function validateReplayExecutionSetup(value: unknown): ReplayExecutionSetup {
  if (
    !isRecord(value) ||
    (value.dispose !== undefined && typeof value.dispose !== 'function') ||
    value.replayBackend !== undefined ||
    !isRecord(value.execution) ||
    typeof value.execution.create !== 'function'
  ) {
    throw invalidPlugin('Native ad execution setup must provide execution.create()');
  }
  return value as ReplayExecutionSetup;
}

export function validateReplayExecution(value: unknown): ReplayExecution {
  if (
    !isRecord(value) ||
    (['inspectAdReplay', 'runAdReplay', 'runReplayTestSuite'] as const).some(
      (name) => typeof value[name] !== 'function',
    )
  ) {
    throw invalidPlugin(
      'Native replay execution must provide inspection, replay and suite execution',
    );
  }
  return value as ReplayExecution;
}

export function validateReplayBackend(id: string, value: unknown): ReplayBackend {
  if (
    !isRecord(value) ||
    value.id !== id ||
    (['collectSourceFiles', 'inspectSource', 'runReplay', 'exportReplayScript'] as const).some(
      (name) => typeof value[name] !== 'function',
    )
  ) {
    throw invalidPlugin(`Replay plugin runtime does not match its backend: ${id}`);
  }
  return value as ReplayBackend;
}
