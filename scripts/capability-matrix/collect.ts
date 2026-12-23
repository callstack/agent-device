// Collects the capability matrix by asking the real runtimes.
//
// Each column is one device shape (see targets.ts). For each one this module
// loads the owning platform runtime against the stub host, gives a cloud column
// its provider session first, calls the same `inspectFacts(device, RUNTIME_OPERATION_NAMES)` the
// `capabilities` command answers from, and keeps the public commands whose
// required runtime operations are all available. The command list and the
// command-to-operation requirements both come from the command registry, so the
// matrix cannot claim a command the registry does not expose.

import { RUNTIME_OPERATION_NAMES } from '@agent-device/contracts/runtime-operation-names';
import { listRuntimeFactCommands } from '@agent-device/command-registry/registry';
import { commandIsAvailableFromFacts } from '@agent-device/command-registry/planned-operations';
import { runtimeModule as appleRuntimeModule } from '@agent-device/platform-apple';
import { createAndroidRuntimeModule } from '@agent-device/platform-android';
import { webSelectionFixture } from '../../src/platform-runtime-web-provider.fixtures.ts';
import { vegaSelectionFixture } from '../../src/platform-runtime-vega-provider.fixtures.ts';
import { harmonySelectionFixture } from '../../src/platform-runtime-harmonyos-provider.fixtures.ts';
import { linuxSelectionFixture } from '../../src/platform-runtime-linux-provider.fixtures.ts';
import { createPluginHost, type RunHostCommand } from '@agent-device/plugins/host';
import testmuPlugin from '@agent-device/testmu';
import browserstackPlugin from '@agent-device/browserstack';
import awsDeviceFarmPlugin from '@agent-device/aws-device-farm';
import revylPlugin from '@agent-device/revyl';
import type { DeviceLease, ProviderDeviceRuntime } from '@agent-device/contracts/device';
import type {
  PlatformRuntimeHost,
  PlatformRuntimeOwner,
  PlatformRuntimeProviderModule,
} from '@agent-device/contracts/platform-runtime-operations';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { createProviderWire, PROVIDER_ENV, stubLimrunSdk, type ProviderWire } from './seams.ts';
import { TARGETS, type Target } from './targets.ts';

const webRuntimeModule = webSelectionFixture().get().runtimeModule;
const vegaRuntimeModule = vegaSelectionFixture().get().runtimeModule;
const harmonyosRuntimeModule = harmonySelectionFixture().get().runtimeModule;
const linuxRuntimeModule = linuxSelectionFixture().get().runtimeModule;

export type CommandSupport = Readonly<{
  /** Public commands the registry derives from runtime facts, in registry order. */
  commands: readonly string[];
  /** Command set per target id. */
  support: ReadonlyMap<string, ReadonlySet<string>>;
  /** Available runtime operations per target id, the finer read the qualified cells use. */
  operations: ReadonlyMap<string, ReadonlySet<string>>;
  /** Admitted subjects per subject-scoped operation (the settings), per target id. */
  subjects: ReadonlyMap<string, SubjectSupport>;
}>;

/** Admitted subjects by operation, for the available operations that list subjects. */
type SubjectSupport = ReadonlyMap<string, ReadonlySet<string>>;

type LocalRuntimeKey = 'apple' | 'android' | 'web' | 'vega' | 'harmonyos' | 'linux';

function localRuntimeKey(device: DeviceInfo): LocalRuntimeKey {
  switch (device.platform) {
    case 'apple':
      return 'apple';
    case 'android':
      return 'android';
    case 'web':
      return 'web';
    case 'vega':
      return 'vega';
    case 'harmonyos':
      return 'harmonyos';
    default:
      return 'linux';
  }
}

/**
 * The public commands a device can run: a command is supported when at least one
 * of its declared operation sets is fully available on that device. This is the
 * same rule the daemon's `capabilities` inventory applies to its facts.
 */
function supportedCommands(
  facts: Awaited<ReturnType<PlatformRuntimeOwner['inspectFacts']>>,
  commands: readonly string[],
): Set<string> {
  // The same rule the daemon's `capabilities` inventory applies, owned by the
  // registry package, so the page and the command cannot disagree.
  const supported = new Set<string>();
  for (const command of commands) {
    if (commandIsAvailableFromFacts(command, facts)) supported.add(command);
  }
  return supported;
}

/** Operations the device's facts mark available, the per-operation read operation rows use. */
function availableOperations(
  facts: Awaited<ReturnType<PlatformRuntimeOwner['inspectFacts']>>,
): Set<string> {
  const available = new Set<string>();
  for (const [operation, fact] of Object.entries(facts.operations)) {
    if (fact?.available === true) available.add(operation);
  }
  return available;
}

/**
 * Subjects each available operation admits. A subject the facts do not list answers with the
 * operation's `unlisted` refusal, so the listed available subjects are the whole admitted set.
 */
function admittedSubjects(
  facts: Awaited<ReturnType<PlatformRuntimeOwner['inspectFacts']>>,
): SubjectSupport {
  const subjects = new Map<string, ReadonlySet<string>>();
  for (const [operation, fact] of Object.entries(facts.operations)) {
    if (fact?.available !== true || fact.subjects === undefined) continue;
    subjects.set(
      operation,
      new Set(
        Object.entries(fact.subjects)
          .filter(([, subject]) => subject.available)
          .map(([subject]) => subject),
      ),
    );
  }
  return subjects;
}

type TargetFacts = Readonly<{
  commands: Set<string>;
  operations: Set<string>;
  subjects: SubjectSupport;
}>;

function targetFacts(
  facts: Awaited<ReturnType<PlatformRuntimeOwner['inspectFacts']>>,
  commands: readonly string[],
): TargetFacts {
  return {
    commands: supportedCommands(facts, commands),
    operations: availableOperations(facts),
    subjects: admittedSubjects(facts),
  };
}

type LocalRuntimes = Readonly<Record<LocalRuntimeKey, PlatformRuntimeOwner>>;

async function loadLocalRuntimes(host: PlatformRuntimeHost): Promise<LocalRuntimes> {
  const android = createAndroidRuntimeModule({ bindAdbHost: async () => undefined });
  const [apple, androidRuntime, web, vega, harmonyos, linux] = await Promise.all([
    appleRuntimeModule.loadRuntime(host),
    android.loadRuntime(host),
    webRuntimeModule.loadRuntime(host),
    vegaRuntimeModule.loadRuntime(host),
    harmonyosRuntimeModule.loadRuntime(host),
    linuxRuntimeModule.loadRuntime(host),
  ]);
  return { apple, android: androidRuntime, web, vega, harmonyos, linux };
}

/** The plugin packages whose factory setup() builds the WebDriver the matrix asks for. */
const CLOUD_WEBDRIVER_PLUGINS: Readonly<Record<string, typeof testmuPlugin | undefined>> = {
  testmu: testmuPlugin,
  browserstack: browserstackPlugin,
  'aws-device-farm': awsDeviceFarmPlugin,
};

async function setupCloudWebDriver(plugin: string, runHostCommand: RunHostCommand) {
  const factory = CLOUD_WEBDRIVER_PLUGINS[plugin];
  if (!factory) throw new Error(`Unknown cloud WebDriver plugin "${plugin}".`);
  const [contribution] = factory().contributes;
  const setup = await contribution.setup({
    ...(await createPluginHost({ env: PROVIDER_ENV, cwd: '/' }, undefined)),
    clientVersion: '0.0.0',
    runHostCommand,
  });
  if (!('runtime' in setup))
    throw new Error('Cloud WebDriver provider setup needs an active runtime');
  const { runtime, platformModule } = setup;
  return {
    runtime: runtime as ProviderDeviceRuntime,
    platformModule: platformModule as PlatformRuntimeProviderModule,
  };
}

function cloudLease(target: Target & { readonly kind: 'cloud-webdriver' }): DeviceLease {
  return {
    leaseId: `lease-${target.id}`,
    leaseProvider: target.provider,
    backend: 'cloud-webdriver',
    platform: target.platform,
    target: 'mobile',
    session: 'session-1',
    workspace: '/workspace',
    runId: 'run-1',
    deviceId: 'provider-device',
  } as unknown as DeviceLease;
}

function limrunLease(target: Target & { readonly kind: 'limrun' }): DeviceLease {
  return {
    leaseId: `lease-${target.platform}`,
    leaseProvider: 'limrun',
    backend: target.backend,
    platform: target.platform,
    target: 'mobile',
    session: 'session-1',
    workspace: '/workspace',
    device: 'limrun',
    runId: 'run-1',
    deviceId: 'provider-device',
  } as unknown as DeviceLease;
}

/**
 * Facts for a hosted column. The provider owns its device record, so the column
 * reads it back from the provider's own inventory after the lease is allocated;
 * a hand-made device would answer for a device that provider never offers.
 */
async function cloudWebDriverSupport(
  target: Target & { readonly kind: 'cloud-webdriver' },
  host: PlatformRuntimeHost,
  wire: ProviderWire,
  commands: readonly string[],
): Promise<TargetFacts> {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = wire.fetch;
  try {
    const { runtime, platformModule } = await setupCloudWebDriver(
      target.plugin,
      wire.runHostCommand,
    );
    const owner = await platformModule.loadRuntime(host);
    const lease = cloudLease(target);
    await runtime.leaseLifecycle.allocate?.(lease, { flags: target.flags } as never);
    const devices = await runtime.deviceInventoryProvider({
      leaseProvider: target.provider,
      leaseId: lease.leaseId,
    } as never);
    const device = devices?.[0];
    if (!device) throw new Error(`Provider "${target.provider}" invented no device for its lease.`);
    return targetFacts(await owner.inspectFacts(device), commands);
  } finally {
    globalThis.fetch = previousFetch;
  }
}

async function limrunSupport(
  targets: ReadonlyArray<Target & { readonly kind: 'limrun' }>,
  host: PlatformRuntimeHost,
  commands: readonly string[],
): Promise<Map<string, TargetFacts>> {
  // The hooks must be in place before the provider's own `@limrun/api` import resolves.
  stubLimrunSdk();
  const { createLimrunRuntime } = await import('@agent-device/limrun/runtime');
  const { createLimrunIosRunner } = await import('@agent-device/limrun/host');
  const { createProviderHostCapabilities } =
    await import('../../src/provider-plugin-host-capabilities.ts');
  const environment = { env: {}, cwd: process.cwd() };
  const capabilities = createProviderHostCapabilities(environment);
  const pluginHost = await createPluginHost(environment, undefined, capabilities);
  const androidHost = await capabilities.loadAndroid();
  const runtime = createLimrunRuntime(
    {
      instances: {
        ios: { apiUrl: 'https://limrun.invalid.test', token: 'limrun-placeholder-token' },
        android: {
          apiUrl: 'https://limrun.invalid.test',
          adbUrl: 'wss://limrun.invalid.test',
          token: 'limrun-placeholder-token',
        },
      },
    },
    {
      clientVersion: '0.0.0',
      // Each provider session takes a route from the Android host capabilities, as at runtime.
      android: {
        createPortReverse: async () => ({}),
        createAdbRoute: () => androidHost.createAdbRoute(),
        closeAdbRoute: androidHost.closeAdbRoute,
        excludeHostSerial: androidHost.excludeHostSerial,
      },
      host: {},
      ios: {
        createRunner: async (session: Parameters<typeof createLimrunIosRunner>[0]) =>
          createLimrunIosRunner(session, {
            apple: await capabilities.loadApple(),
            kit: await capabilities.loadHostKit(),
            env: {},
            clientVersion: '0.0.0',
            emitDiagnostic: pluginHost.diagnostics.emit,
          }),
      },
    } as never,
    { includePlatformModule: true },
  );
  const owner = await runtime.platformModule.loadRuntime(host);
  const support = new Map<string, TargetFacts>();
  for (const target of targets) {
    await namingTarget(target, async () => {
      // Limrun facts are session-gated: the lease must exist before the runtime answers.
      await runtime.runtime.leaseLifecycle.allocate?.(limrunLease(target), { flags: {} } as never);
      support.set(target.id, targetFacts(await owner.inspectFacts(target.device), commands));
    });
  }
  return support;
}

/**
 * Revyl's execution API as far as one allocation reads it: the start, the worker's readiness, and
 * health. Facts never reach a real backend; every other path is refused so a new call shows up here.
 */
async function revylFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  if (url.pathname.endsWith('/start_device')) {
    const request = JSON.parse(String(init?.body ?? '{}')) as { session_id?: string };
    return json({ workflow_run_id: 'run-1', session_id: request.session_id });
  }
  if (url.pathname.includes('/streaming/worker-connection/')) {
    return json({ status: 'ready', worker_ws_url: 'wss://revyl.invalid.test/ws' });
  }
  if (url.pathname.endsWith('/health')) {
    return json({ device_connected: true, screen_width: 440, screen_height: 956 });
  }
  return new Response(JSON.stringify({ detail: `no fixture for ${url.pathname}` }), {
    status: 404,
  });
}

/** Facts for a Revyl column, read from the plugin's own runtime after one allocation. */
async function revylSupport(
  target: Target & { readonly kind: 'revyl' },
  host: PlatformRuntimeHost,
  commands: readonly string[],
): Promise<TargetFacts> {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = revylFetch as typeof fetch;
  try {
    const plugin = revylPlugin({
      apiKey: 'revyl-placeholder-key',
      apiUrl: 'https://revyl.invalid.test',
    });
    const [contribution] = plugin.contributes;
    if (contribution.kind !== 'provider') throw new Error('The Revyl plugin exposes no setup().');
    const created = await contribution.setup({ env: {}, clientVersion: '0.0.0' } as never);
    if (!('runtime' in created)) throw new Error('The Revyl plugin built no device runtime.');
    const runtime = created.runtime as unknown as ProviderDeviceRuntime;
    const owner = (await created.platformModule.loadRuntime(host as never)) as PlatformRuntimeOwner;
    const leaseId = `lease-${target.platform}`;
    await runtime.leaseLifecycle?.allocate?.(
      {
        leaseId,
        leaseProvider: 'revyl',
        backend: target.backend,
        tenantId: 't',
        runId: 'run-1',
      } as never,
      { flags: {} } as never,
    );
    const devices = await runtime.deviceInventoryProvider?.({
      leaseProvider: 'revyl',
      leaseId,
    } as never);
    const device = devices?.[0];
    if (!device) throw new Error('Revyl invented no device for its lease.');
    const facts = targetFacts(await owner.inspectFacts(device), commands);
    await runtime.shutdown?.();
    return facts;
  } finally {
    globalThis.fetch = previousFetch;
  }
}

/** Re-raises a fact-collection failure with the column whose collection produced it. */
async function namingTarget(target: Target, collect: () => Promise<void>): Promise<void> {
  try {
    await collect();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Capability facts failed for target "${target.id}" (${target.label}): ${reason}`,
    );
  }
}

export async function collectCommandSupport(host: PlatformRuntimeHost): Promise<CommandSupport> {
  const commands = listRuntimeFactCommands();
  const support = new Map<string, ReadonlySet<string>>();
  const operations = new Map<string, ReadonlySet<string>>();
  const subjects = new Map<string, SubjectSupport>();
  const record = (id: string, facts: TargetFacts) => {
    support.set(id, facts.commands);
    operations.set(id, facts.operations);
    subjects.set(id, facts.subjects);
  };
  const locals = await loadLocalRuntimes(host);

  for (const target of TARGETS) {
    if (target.kind !== 'local') continue;
    const owner = locals[localRuntimeKey(target.device)];
    await namingTarget(target, async () => {
      record(
        target.id,
        targetFacts(await owner.inspectFacts(target.device, RUNTIME_OPERATION_NAMES), commands),
      );
    });
  }

  const wire = createProviderWire();
  for (const target of TARGETS) {
    if (target.kind !== 'cloud-webdriver') continue;
    await namingTarget(target, async () => {
      record(target.id, await cloudWebDriverSupport(target, host, wire, commands));
    });
  }

  const limrunTargets = TARGETS.filter(
    (target): target is Target & { readonly kind: 'limrun' } => target.kind === 'limrun',
  );
  for (const [id, facts] of await limrunSupport(limrunTargets, host, commands)) {
    record(id, facts);
  }

  for (const target of TARGETS) {
    if (target.kind !== 'revyl') continue;
    await namingTarget(target, async () => {
      record(target.id, await revylSupport(target, host, commands));
    });
  }

  return { commands, support, operations, subjects };
}
