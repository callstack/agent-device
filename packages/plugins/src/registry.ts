import type { PlatformHost, RegisteredPlatformSetup } from './platform.ts';
import type { MacOsPlatformLeafRegistration } from '@agent-device/contracts/macos-platform-leaf';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type { HostedPluginAttachment } from '@agent-device/contracts/hosted-attachment';
import {
  NATIVE_REPLAY_BACKEND,
  type ReplayExecution,
  type ReplayExecutionResolver,
} from '@agent-device/contracts/replay-execution';
import type { ReplayBackend } from '@agent-device/contracts/replay-backend';
import type {
  ReplayBackendResolver,
  ReplayBackendSetup,
  ReplayExecutionSetup,
} from './replay-backend.ts';
import { AppError, PLUGIN_INSTALLATION_REASONS } from '@agent-device/kernel/errors';
import { isRecord } from '@agent-device/kernel/record';
import type { ProviderDeviceRuntime } from '@agent-device/contracts/device';
import type { PlatformRuntimeProviderModule } from '@agent-device/contracts/platform-runtime-operations';
import {
  PLUGIN_REASONS,
  type Contribution,
  type HostedAttachmentSupport,
  type PluginConnection,
  type PluginFailureReason,
  type ProviderContribution,
} from './contract.ts';
import type { RegisteredConnection } from './connection.ts';
import { createPluginHost, createReplaySetupHost } from './host.ts';
import {
  NO_PLUGIN_CREDENTIALS,
  readPluginDormancy,
  type PluginCleanupOutcome,
  type PluginCleanupStep,
  type PluginDormancy,
  type PluginInventoryEntry,
  type PluginSource,
} from '@agent-device/contracts/plugin-inventory';
import { describePluginFailure } from './inventory.ts';
import {
  assertProviderRuntime,
  claimKeyOf,
  duplicateClaimError,
  identityOfClaim,
  invalidPlugin,
  readableClaimsOfValue,
  reservedClaimError,
  validateAgentDevicePlugin,
  validateClaimSetup,
  validateReplayBackend,
  validateReplayExecution,
  type ClaimKind,
  type PluggedClaim,
} from './validate.ts';

/**
 * One plugin a source offers the registry. Sources differ only in how a candidate loads; the
 * registry validates, claims and sets up every candidate the same way.
 */
export type PluginCandidate = Readonly<{
  source: PluginSource;
  package?: string;
  version?: string;
  selectionStamp?: string;
  /** Holds its declared claims without registering or listing them: a built-in that is not configured. */
  dormant?: boolean;
  /** The `options` the store passes to the host when it calls the factory. */
  hostOptions?: Record<string, unknown>;
  /**
   * The claims the package's `agent-device` metadata declares, validated before import. The registry
   * reserves them as soon as it reaches this candidate, so a slot that then fails to load keeps them,
   * and once the factory runs its returned claims must equal these, in any order.
   */
  declaredClaims?: readonly PluggedClaim[];
  /** Returns the unvalidated plugin, or throws the reason it cannot load. */
  load(): Promise<unknown> | unknown;
}>;

/** Holds provider ids without loading anything, as the built-in sources do for their own. */
export function claimProviderIds(providers: readonly string[]): PluginCandidate[] {
  return providers.map((provider) => ({
    source: 'builtin',
    dormant: true,
    declaredClaims: [{ kind: 'provider', id: provider }],
    load: () => undefined,
  }));
}

export type PluginRegistryPolicy = Readonly<{
  platformHost?: PlatformHost;
  assertSelectionCurrent?(packageName: string): void;
  /** What the root adds to every provider setup host. */
  hostCapabilities?(host: HostEnvironment): object | Promise<object>;
  /**
   * Binds the one provider of this package that supports hosted attachments, instead of calling
   * `setup` on any provider. The caller selects the package with {@link hostedAttachmentClaimOf}.
   */
  hostedAttachment?: HostedPluginAttachment;
}>;

/** A loaded provider contribution that can drive a cloud-booked session. */
export type HostedAttachmentClaim = Readonly<{
  provider: string;
  support: HostedAttachmentSupport;
  /** Every credential variable the provider declares; none of them reaches an attachment. */
  credentialVariables: readonly string[];
}>;

export type ProviderRegistration = Readonly<{
  provider: string;
  source: PluginSource;
  runtime: ProviderDeviceRuntime;
  platformModule: PlatformRuntimeProviderModule;
  /** The plugin's own cleanup, run once by {@link ProviderRegistry.close} after the runtime shuts down. */
  dispose?: () => Promise<void> | void;
}>;

/** Every claim held in one claim space, keyed so a leaf claim is a different holding than its id. */
type ClaimedClaims = Map<ClaimKind, Set<string>>;

/**
 * What one claim occupies in its space: the id, with the leaf appended when the claim narrows. The
 * spaces compare this rather than the bare id, so the `apple` family claim and a package's macOS leaf
 * holding coexist and two packages cannot both hold the same leaf.
 */
function claimHolding(claim: PluggedClaim): string {
  return claim.appleOs === undefined ? claim.id : `${claim.id}:${claim.appleOs}`;
}

type Claim = PluggedClaim & {
  slot: Slot;
  contribution: Contribution;
  failure?: AppError;
  dormant?: PluginDormancy;
  registration?: ProviderRegistration;
  platformSetup?: RegisteredPlatformSetup;
  platformLeaf?: MacOsPlatformLeafRegistration;
  replaySetup?: ReplayBackendSetup | ReplayExecutionSetup;
  replayLoading?: Promise<ReplayBackend>;
  executionLoading?: Promise<ReplayExecution>;
  replayFailure?: AppError;
};

type FailedClaim = PluggedClaim & { slot: Slot; failure: AppError };
type ClaimEntry = Claim | FailedClaim;

/** A candidate's finalized claims, after its reservations and load have settled. */
type Slot = {
  candidate: PluginCandidate;
  failure?: AppError;
  claims: ClaimEntry[];
};

/** Candidates whose claims are already reserved, with every load outcome settled. */
export type ResolvedProviderPlugins = Readonly<{
  /** The connection callbacks of every loaded provider claim, by provider. */
  connections: ReadonlyMap<string, RegisteredConnection>;
  /** Every provider id claimed, including failed and dormant plugins. */
  claimedProviders: readonly string[];
  /** The loaded provider contributions that support hosted attachments, by package name. */
  hostedAttachments: ReadonlyMap<string, readonly HostedAttachmentClaim[]>;
  inventory(): readonly PluginInventoryEntry[];
  /** @internal Consumed by {@link startProviderRegistry}, which owns setup and cleanup. */
  slots: readonly Slot[];
}>;

export type ProviderRegistry = Readonly<{
  registrations: readonly ProviderRegistration[];
  platforms: readonly RegisteredPlatformSetup[];
  /** The leaf setups: operations a bundled family's owner delegates to an installed package. */
  platformLeaves: readonly MacOsPlatformLeafRegistration[];
  resolveReplayBackend: ReplayBackendResolver;
  resolveReplayExecution: ReplayExecutionResolver;
  claimedProviders: readonly string[];
  inventory: readonly PluginInventoryEntry[];
  /**
   * The one cleanup owner. Closes activated registrations in reverse activation order, shutting
   * each runtime down before its disposer, and reports what happened to each. It runs once; later
   * calls return the same outcomes. It never throws and never wraps a runtime.
   */
  close(): Promise<readonly PluginCleanupOutcome[]>;
}>;

/**
 * Loads and validates the candidates in order. Each one reserves its declared claims first, so the
 * first candidate to name a claim keeps it even when that claim later fails; a later one with the
 * same claim is recorded as failed. A plugin that cannot load never stops the others.
 */
export async function resolveProviderPlugins(
  candidates: readonly PluginCandidate[],
): Promise<ResolvedProviderPlugins> {
  const slots: Slot[] = [];
  const claimed: ClaimedClaims = new Map();
  for (const candidate of candidates) {
    const slot: Slot = { candidate, claims: [] };
    slots.push(slot);
    const reservations = reserveDeclaredClaims(candidate, claimed);
    if (!candidate.dormant) await loadSlot(slot, claimed, reservations);
  }

  return Object.freeze({
    connections: new Map(
      slots.flatMap(({ claims }) =>
        claims.flatMap((claim) => {
          if (!('contribution' in claim) || claim.contribution.kind !== 'provider') return [];
          const { connection } = claim.contribution;
          return connection
            ? [
                [
                  claim.id,
                  withConnectionHost(connection, claim.slot.candidate.hostOptions),
                ] as const,
              ]
            : [];
        }),
      ),
    ),
    claimedProviders: [...(claimed.get('provider') ?? [])],
    hostedAttachments: hostedAttachmentsOf(slots),
    inventory: () => slots.flatMap(describeSlot),
    slots,
  });
}

function hostedAttachmentsOf(slots: readonly Slot[]): Map<string, HostedAttachmentClaim[]> {
  const byPackage = new Map<string, HostedAttachmentClaim[]>();
  for (const { candidate, claims } of slots) {
    if (candidate.package === undefined) continue;
    for (const claim of claims) {
      if (!('contribution' in claim) || claim.contribution.kind !== 'provider') continue;
      const support = claim.contribution.hostedAttachment;
      if (!support) continue;
      const entries = byPackage.get(candidate.package) ?? [];
      const { variables, byBackend } = claim.contribution.credentials;
      const credentialVariables = [
        ...new Set([...variables, ...Object.values(byBackend ?? {}).flat()]),
      ];
      entries.push({ provider: claim.id, support, credentialVariables });
      byPackage.set(candidate.package, entries);
    }
  }
  return byPackage;
}

/**
 * The one hosted attachment claim of a package. A package with none, or with more than one, is not
 * eligible: core never guesses which provider drives the session.
 */
export function hostedAttachmentClaimOf(
  hostedAttachments: ResolvedProviderPlugins['hostedAttachments'],
  packageName: string,
): HostedAttachmentClaim | undefined {
  const claims = hostedAttachments.get(packageName);
  return claims?.length === 1 ? claims[0] : undefined;
}

/**
 * Reserves each declared claim in its own space, in deterministic candidate order. The first claim
 * of a kind and id wins; a later one is recorded as failed against its own slot, and so is a claim of
 * an id the host reserves. A dormant slot holds its claims without listing them.
 */
function reserveDeclaredClaims(candidate: PluginCandidate, claimed: ClaimedClaims) {
  return new Map(
    (candidate.declaredClaims ?? []).map((claim) => [
      claimKeyOf(claim),
      { claim, failure: claimObstacle(claimed, claim) },
    ]),
  );
}

/**
 * Why this claim cannot be held: its id belongs to the host, or its space already names it. Nothing
 * is reserved when there is an obstacle.
 */
function claimObstacle(claimed: ClaimedClaims, claim: PluggedClaim): AppError | undefined {
  const reserved = reservedClaimError(claim);
  if (reserved !== undefined) return reserved;
  return reserveClaim(claimed, claim) ? undefined : duplicateClaimError(claim);
}

/** Whether this claim's space had not been named yet, which is what keeps the claim for its slot. */
function reserveClaim(claimed: ClaimedClaims, claim: PluggedClaim): boolean {
  let ids = claimed.get(claim.kind);
  if (ids === undefined) claimed.set(claim.kind, (ids = new Set()));
  const holding = claimHolding(claim);
  if (ids.has(holding)) return false;
  ids.add(holding);
  return true;
}

/**
 * Runs one slot's factory and matches its contributions to the claims already reserved for the slot.
 * A slot that declares no claims claims what its factory returns, so an embedder's plugin competes
 * for the same spaces the same way.
 */
async function loadSlot(
  slot: Slot,
  claimed: ClaimedClaims,
  reservations: ReturnType<typeof reserveDeclaredClaims>,
): Promise<void> {
  let raw: unknown;
  try {
    raw = await slot.candidate.load();
    const returned = validateAgentDevicePlugin(raw);
    assertDeclaredClaims(slot.candidate, returned);
    const declaredOrder = [...reservations.keys()];
    slot.claims = [...returned]
      .sort((a, b) => declaredOrder.indexOf(claimKeyOf(a)) - declaredOrder.indexOf(claimKeyOf(b)))
      .map(({ contribution, ...claim }) => {
        const reserved = reservations.get(claimKeyOf(claim));
        const failure = reserved ? reserved.failure : claimObstacle(claimed, claim);
        return failure ? { ...claim, slot, failure } : { ...claim, slot, contribution };
      });
  } catch (error) {
    const failure = asPluginFailure(error, PLUGIN_REASONS.loadFailed.reason);
    slot.failure = failure;
    slot.claims = failedLoadClaims(slot, claimed, reservations, raw, failure);
  }
}

function failedLoadClaims(
  slot: Slot,
  claimed: ClaimedClaims,
  reservations: ReturnType<typeof reserveDeclaredClaims>,
  raw: unknown,
  failure: AppError,
): FailedClaim[] {
  if (slot.candidate.declaredClaims !== undefined) {
    return [...reservations.values()].map(({ claim, failure: reservationFailure }) => ({
      ...claim,
      slot,
      failure: reservationFailure ?? failure,
    }));
  }
  let readable: readonly PluggedClaim[];
  try {
    readable = readableClaimsOfValue(raw);
  } catch {
    // The declaration names a leaf its id cannot narrow, so it owns no claim: recording it against
    // the widened id would deny that id to a package that really holds it. The slot reports the
    // refusal the load raised.
    return [];
  }
  return readable.map((claim) => {
    reserveClaim(claimed, claim);
    return { ...claim, slot, failure };
  });
}

/**
 * After the factory runs, declared and returned claims must be exactly equal, unordered. One rule,
 * shared by the registry's slot load and the identity loader: the package's static claims and its
 * factory's answers name the same claim space.
 */
export function assertClaimsMatchDeclaration(
  declared: readonly PluggedClaim[] | undefined,
  packageName: string | undefined,
  returned: readonly PluggedClaim[],
): void {
  if (declared === undefined) return;
  const sortedDeclared = declared.map(claimKeyOf).sort();
  const sortedReturned = returned.map(claimKeyOf).sort();
  if (
    sortedDeclared.length !== sortedReturned.length ||
    sortedDeclared.some((key, index) => key !== sortedReturned[index])
  ) {
    throw new AppError(
      'INVALID_ARGS',
      `Plugin factory claims do not match its package metadata: ${packageName ?? 'candidate'}`,
      {
        reason: PLUGIN_REASONS.invalidPlugin.reason,
        declared: sortedDeclared,
        returned: sortedReturned,
      },
    );
  }
}

function assertDeclaredClaims(candidate: PluginCandidate, returned: readonly PluggedClaim[]): void {
  assertClaimsMatchDeclaration(candidate.declaredClaims, candidate.package, returned);
}

type RegistryScope = 'all' | 'replay-backends' | 'platforms';

/**
 * Sets up every loaded claim in order. A claim whose setup throws, or returns a result the registry
 * refuses, is cleaned up and recorded as failed; the remaining claims still activate, so a broken
 * provider never disables a replay claim from the same package. The provider path sets up provider
 * claims only; the replay path sets up replay claims only.
 */
export async function startProviderRegistry(
  resolved: ResolvedProviderPlugins,
  host: HostEnvironment,
  policy: PluginRegistryPolicy = {},
  scope: RegistryScope = 'all',
): Promise<ProviderRegistry> {
  const claims = resolved.slots.flatMap((slot) =>
    slot.claims.filter((claim) => 'contribution' in claim),
  );
  await setUpClaims(claims, host, policy, scope);
  const registrations = claims.flatMap(({ registration }) => (registration ? [registration] : []));
  let closed = false;
  const inventory = [...resolved.inventory()];
  const refreshInventory = () => inventory.splice(0, inventory.length, ...resolved.inventory());
  return Object.freeze({
    registrations,
    platforms: Object.freeze(
      claims.flatMap(({ platformSetup }) => (platformSetup ? [platformSetup] : [])),
    ),
    platformLeaves: Object.freeze(
      claims.flatMap(({ platformLeaf }) => (platformLeaf ? [platformLeaf] : [])),
    ),
    claimedProviders: resolved.claimedProviders,
    inventory,
    resolveReplayBackend: async (id, host, packageName) => {
      if (closed)
        throw new AppError('COMMAND_FAILED', 'Plugin registry is closed', {
          reason: PLUGIN_REASONS.registryClosed.reason,
        });
      const claim = requireReplayClaim(
        resolved,
        { kind: 'replay-backend', id },
        packageName,
        policy,
      );
      return await resolveRegisteredReplayBackend(claim, refreshInventory, host);
    },
    resolveReplayExecution: async (packageName) => {
      if (closed)
        throw new AppError('COMMAND_FAILED', 'Plugin registry is closed', {
          reason: PLUGIN_REASONS.registryClosed.reason,
        });
      const claim = requireReplayClaim(
        resolved,
        { kind: 'replay-execution', id: NATIVE_REPLAY_BACKEND },
        packageName,
        policy,
      );
      return await resolveRegisteredReplayExecution(claim, refreshInventory);
    },
    // Reverse activation order, per ADR 0034: a claim activated later starts its teardown first,
    // and each runtime shuts down before its own disposer. Claims own independent resources, so
    // their teardowns run concurrently and one hanging disposer cannot stall the others.
    close: once(async () => {
      closed = true;
      const activated = claims.filter(
        (claim) =>
          claim.registration || claim.replaySetup || claim.platformSetup || claim.platformLeaf,
      );
      return await Promise.all([...activated].reverse().map((claim) => cleanUpClaim(claim)));
    }),
  });
}

async function setUpClaims(
  claims: readonly Claim[],
  host: HostEnvironment,
  policy: PluginRegistryPolicy,
  scope: RegistryScope,
): Promise<void> {
  for (const claim of claims) {
    try {
      await setUpClaim(claim, host, policy, scope);
    } catch (error) {
      claim.failure = asPluginFailure(error, PLUGIN_REASONS.setupFailed.reason);
      claim.registration = undefined;
      claim.replaySetup = undefined;
      claim.platformSetup = undefined;
      claim.platformLeaf = undefined;
    }
  }
}

async function setUpClaim(
  claim: Claim,
  host: HostEnvironment,
  policy: PluginRegistryPolicy,
  scope: RegistryScope,
): Promise<void> {
  const contribution = claim.contribution;
  if (contribution.kind === 'provider') {
    if (scope === 'all') await setUpProviderClaim(claim, contribution, host, policy);
    return;
  }
  // The darwin-identity claim activates nothing here: this process's loader injected its observer
  // into host-kit's hook before the registry ran, and there is no setup result to validate.
  if (contribution.kind === 'darwin-identity') return;
  if (contribution.kind === 'platform') {
    if (scope === 'replay-backends') return;
    if (!policy.platformHost)
      throw new AppError('COMMAND_FAILED', 'Platform setup requires a platform host', {
        reason: PLUGIN_REASONS.platformHostMissing.reason,
      });
    const result = await contribution.setup(policy.platformHost);
    const setup = Object.freeze(
      validateClaimSetup(
        { kind: contribution.kind, id: contribution.family, appleOs: claim.appleOs },
        result,
      ),
    );
    if ('bind' in setup) claim.platformLeaf = setup;
    else claim.platformSetup = setup;
    return;
  }
  if (scope === 'platforms') return;
  const result = await contribution.setup(createReplaySetupHost());
  try {
    claim.replaySetup = validateClaimSetup({ kind: contribution.kind, id: claim.id }, result);
  } catch (error) {
    await cleanUpRejectedSetup(result);
    throw error;
  }
}

async function resolveRegisteredReplayBackend(
  claim: Claim,
  refreshInventory: () => void,
  host: import('@agent-device/contracts/replay-backend').ReplayBackendHost,
): Promise<ReplayBackend> {
  if (claim.failure !== undefined) throw replayClaimError(claim);
  const setup = claim.replaySetup;
  const replayBackend = setup && 'replayBackend' in setup ? setup.replayBackend : undefined;
  if (!replayBackend) throw invalidPlugin(`Replay backend was not set up: ${claim.id}`);
  return await (claim.replayLoading ??= Promise.resolve().then(async () => {
    try {
      const backend = validateReplayBackend(claim.id, await replayBackend.create(host));
      claim.replayFailure = undefined;
      refreshInventory();
      return backend;
    } catch (error) {
      claim.replayLoading = undefined;
      claim.replayFailure = asPluginFailure(error, PLUGIN_REASONS.loadFailed.reason);
      refreshInventory();
      throw replayClaimError(claim);
    }
  }));
}

async function resolveRegisteredReplayExecution(
  claim: Claim,
  refreshInventory: () => void,
): Promise<ReplayExecution> {
  if (claim.failure !== undefined) throw replayClaimError(claim);
  const setup = claim.replaySetup;
  const execution = setup && 'execution' in setup ? setup.execution : undefined;
  if (!execution) throw invalidPlugin('Native replay plugin must provide execution.create()');
  return await (claim.executionLoading ??= Promise.resolve().then(async () => {
    try {
      const runtime = validateReplayExecution(await execution.create());
      claim.replayFailure = undefined;
      refreshInventory();
      return runtime;
    } catch (error) {
      claim.executionLoading = undefined;
      claim.replayFailure = asPluginFailure(error, PLUGIN_REASONS.loadFailed.reason);
      refreshInventory();
      throw replayClaimError(claim);
    }
  }));
}

/** The store selection owns a store-sourced slot's claim, whatever its outcome. */
function assertStoreSelectionCurrent(
  slot: Slot,
  assertSelectionCurrent: ((packageName: string) => void) | undefined,
): void {
  if (slot.candidate.source !== 'store' || slot.candidate.package === undefined) return;
  assertSelectionCurrent?.(slot.candidate.package);
}

/**
 * The claim a resolution answers, in candidate order, so the first candidate that named it
 * owns what a resolution surfaces. A candidate that failed before its claims were readable still
 * answers for the selection that named it, so a chosen plugin keeps its own reason instead of
 * reporting absence.
 */
function findClaim(
  resolved: ResolvedProviderPlugins,
  claim: PluggedClaim,
  packageName: string | undefined,
  assertSelectionCurrent?: (packageName: string) => void,
): ClaimEntry | undefined {
  const wanted = claimKeyOf(claim);
  for (const slot of resolved.slots) {
    const held = slot.claims.find((entry) => claimKeyOf(entry) === wanted);
    if (held === undefined) continue;
    assertStoreSelectionCurrent(slot, assertSelectionCurrent);
    return held;
  }
  // A store package that failed before it could name any claim still answers for the name its
  // selection chose, so a chosen plugin never reports that it is absent.
  const failedSlot = resolved.slots.find(
    (slot) =>
      packageName !== undefined &&
      slot.candidate.package === packageName &&
      slot.claims.length === 0 &&
      slot.failure !== undefined,
  );
  if (failedSlot?.failure !== undefined) {
    assertStoreSelectionCurrent(failedSlot, assertSelectionCurrent);
    return { ...claim, slot: failedSlot, failure: failedSlot.failure };
  }
  return undefined;
}

function requireReplayClaim(
  resolved: ResolvedProviderPlugins,
  claim: PluggedClaim,
  packageName: string | undefined,
  policy: PluginRegistryPolicy,
): Claim {
  const found = findClaim(resolved, claim, packageName, policy.assertSelectionCurrent);
  if (found) {
    if ('contribution' in found) return found;
    throw replayClaimError(found);
  }
  if (policy.hostedAttachment) {
    throw new AppError(
      'UNSUPPORTED_OPERATION',
      `Replay backend ${claim.id} is unavailable for this hosted session.`,
      {
        reason: PLUGIN_REASONS.hostedReplayUnavailable.reason,
        backend: claim.id,
        hint: 'This daemon loads only the assigned provider package. Use a daemon that can load the required replay plugin.',
      },
    );
  }
  if (packageName) policy.assertSelectionCurrent?.(packageName);
  throw new AppError('INVALID_ARGS', `Replay backend is not installed: ${claim.id}`, {
    reason: PLUGIN_INSTALLATION_REASONS.notInstalled.reason,
    backend: claim.id,
  });
}

function replayClaimError(claim: ClaimEntry): AppError {
  const error = asPluginFailure(claimFailure(claim), PLUGIN_REASONS.loadFailed.reason);
  const packageName = claim.slot.candidate.package;
  return new AppError(
    error.code,
    error.message,
    {
      ...error.details,
      ...(packageName
        ? {
            package: packageName,
            updateCommand: `agent-device plugins update ${packageName}`,
            hint: `Repair or update ${packageName} on this host, then restart the daemon and retry the original invocation with all its arguments.`,
          }
        : {
            hint: 'Repair the supplied replay plugin, then close and recreate the embedded runtime. Retry the original invocation with all its arguments.',
          }),
    },
    error,
  );
}

async function cleanUpClaim(claim: Claim): Promise<PluginCleanupOutcome> {
  if (claim.registration) {
    const { provider, source, runtime, dispose } = claim.registration;
    const shutdown = await attempt(async () => await runtime.shutdown());
    const disposed = await attempt(async () => await dispose?.());
    return { provider, source, shutdown, dispose: disposed };
  }
  const setup = claim.replaySetup;
  const identity = identityOfClaim(claim);
  if (!setup)
    return {
      ...identity,
      source: claim.slot.candidate.source,
      shutdown: { status: 'ok' },
      dispose: { status: 'ok' },
    };
  await (claim.replayLoading ?? claim.executionLoading)?.catch(() => {});
  return {
    ...identity,
    source: claim.slot.candidate.source,
    shutdown: { status: 'ok' },
    dispose: await attempt(async () => await setup.dispose?.()),
  };
}

/** A plugin's connection with the host it declares added to each context. */
function withConnectionHost(
  connection: PluginConnection,
  hostOptions: Record<string, unknown> | undefined,
): RegisteredConnection {
  return {
    capabilities: connection.capabilities,
    profileFacts: connection.profileFacts,
    resolve: async (context) =>
      await connection.resolve({
        ...context,
        host: await createPluginHost({ env: context.env, cwd: context.cwd }, hostOptions),
      }),
    verify: async (context) =>
      await connection.verify({
        ...context,
        host: await createPluginHost({ env: context.env, cwd: context.cwd }, hostOptions),
      }),
  };
}

async function setUpProviderClaim(
  claim: Claim,
  contribution: ProviderContribution,
  host: HostEnvironment,
  policy: PluginRegistryPolicy,
): Promise<void> {
  const hosted = policy.hostedAttachment;
  const support = contribution.hostedAttachment;
  // A hosted attachment never falls through to direct setup, not even for another provider.
  if (hosted && (claim.slot.candidate.package !== hosted.plugin || !support)) return;
  const capabilities = await policy.hostCapabilities?.(host);
  const pluginHost = await createPluginHost(host, claim.slot.candidate.hostOptions, capabilities);
  const result =
    hosted && support
      ? await support.bind(pluginHost, hosted.input)
      : await contribution.setup(pluginHost);
  try {
    if (!isRecord(result))
      throw invalidPlugin(`Plugin setup must return a runtime: ${contribution.provider}`);
    if (result.dormant !== undefined) {
      if (hosted)
        throw invalidPlugin(`Plugin attachment must return a runtime: ${contribution.provider}`);
      claim.dormant = validateDormantSetup(result, contribution.provider);
      return;
    }
    const runtime = result.runtime as ProviderDeviceRuntime;
    const platformModule = result.platformModule as PlatformRuntimeProviderModule;
    assertProviderRuntime(contribution.provider, runtime, platformModule);
    const dispose = result.dispose?.bind(result);
    claim.registration = {
      provider: contribution.provider,
      source: claim.slot.candidate.source,
      runtime,
      platformModule,
      ...(dispose ? { dispose } : {}),
    };
  } catch (error) {
    await cleanUpRejectedSetup(result);
    throw error;
  }
}

function validateDormantSetup(result: Record<string, unknown>, provider: string): PluginDormancy {
  const dormant = readPluginDormancy(result.dormant);
  if (
    !dormant ||
    result.runtime !== undefined ||
    result.platformModule !== undefined ||
    result.dispose !== undefined
  ) {
    throw invalidPlugin(
      `Plugin dormant setup must supply a reason and message without a runtime: ${provider}`,
    );
  }
  return dormant;
}

async function cleanUpRejectedSetup(result: unknown): Promise<void> {
  if (!isRecord(result)) return;
  const runtime = result.runtime as ProviderDeviceRuntime | undefined;
  // The same order a registered plugin shuts down in: the runtime first, then `dispose`.
  try {
    if (typeof runtime?.shutdown === 'function') await runtime.shutdown();
  } catch {}
  try {
    if (typeof result.dispose === 'function') await (result.dispose as () => unknown)();
  } catch {}
}

/** A thrown value that is not already typed becomes a typed failure the inventory can key on. */
function asPluginFailure(error: unknown, reason: PluginFailureReason) {
  if (error instanceof AppError) {
    return typeof error.details?.reason === 'string'
      ? error
      : new AppError(error.code, error.message, { ...error.details, reason }, error);
  }
  return new AppError(
    'COMMAND_FAILED',
    error instanceof Error ? error.message : String(error),
    { reason },
    error,
  );
}

function describeSlot(slot: Slot): PluginInventoryEntry[] {
  if (slot.candidate.dormant) return [];
  if (slot.claims.length > 0) return slot.claims.flatMap(describeClaim);
  return [
    {
      source: slot.candidate.source,
      ...identityOfCandidate(slot.candidate),
      state: 'failed',
      error: describePluginFailure(slot.failure),
      credentials: NO_PLUGIN_CREDENTIALS,
    },
  ];
}

function claimFailure(claim: ClaimEntry): AppError | undefined {
  return claim.failure ?? ('contribution' in claim ? claim.replayFailure : undefined);
}

function describeClaim(claim: ClaimEntry): PluginInventoryEntry[] {
  const failure = claimFailure(claim);
  const { candidate } = claim.slot;
  const base = {
    ...identityOfClaim(claim),
    source: candidate.source,
    ...identityOfCandidate(candidate),
  };
  if (failure !== undefined) {
    return [
      {
        ...base,
        state: 'failed',
        error: describePluginFailure(failure),
        credentials: NO_PLUGIN_CREDENTIALS,
      },
    ];
  }
  const contribution = 'contribution' in claim ? claim.contribution : undefined;
  const credentials = claimCredentials(contribution);
  if ('dormant' in claim && claim.dormant !== undefined) {
    return [{ ...base, provider: claim.id, state: 'dormant', dormant: claim.dormant, credentials }];
  }
  return [{ ...base, state: 'active', credentials }];
}

function identityOfCandidate(candidate: PluginCandidate): {
  package?: string;
  version?: string;
} {
  return {
    ...(candidate.package !== undefined ? { package: candidate.package } : {}),
    ...(candidate.version !== undefined ? { version: candidate.version } : {}),
  };
}

function claimCredentials(contribution: Contribution | undefined) {
  if (contribution?.kind !== 'provider') return NO_PLUGIN_CREDENTIALS;
  return {
    variables: [...contribution.credentials.variables],
    byBackend: Object.fromEntries(
      Object.entries(contribution.credentials.byBackend ?? {}).map(([backend, names]) => [
        backend,
        [...names],
      ]),
    ),
  };
}

async function attempt(step: () => Promise<unknown>): Promise<PluginCleanupStep> {
  try {
    await step();
    return { status: 'ok' };
  } catch (error) {
    return { status: 'failed', error: describePluginFailure(error) };
  }
}

function once<T>(run: () => Promise<T>): () => Promise<T> {
  let started: Promise<T> | undefined;
  return () => (started ??= run());
}
