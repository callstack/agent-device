import type {
  MetroPrepareOptions,
  MetroPrepareResult,
  MetroReloadOptions,
  MetroReloadResult,
} from '@agent-device/contracts/remote';
import { AppError } from '@agent-device/kernel/errors';
import type { CommandSchemaOverride } from '@agent-device/command-registry/command-schema';
import {
  booleanField,
  enumField,
  integerField,
  jsonSchemaField,
  operatorField,
  requiredField,
  stringField,
  stringSchema,
} from '../command-input.ts';
import { defineCommandFacet, defineCommandFamilyFromFacets } from '../family/types.ts';
import { defineFieldCommandMetadata } from '../field-command-contract.ts';
import type { CliReader } from '../cli-grammar/types.ts';
import {
  METRO_PREPARE_FLAGS,
  METRO_RELOAD_FLAGS,
} from '@agent-device/command-registry/flag-groups';
import { readMetroPrepareKind } from './prepare-kind.ts';

const METRO_COMMAND_NAME = 'metro';
const METRO_ACTION_VALUES = ['prepare', 'reload'] as const;

const metroCommandDescription =
  'Prepare a React Native development server or ask connected apps to reload, using the development server this session is bound to. Explicit runtime inputs override that binding for one call.';

export const metroCommandMetadata = defineFieldCommandMetadata(
  METRO_COMMAND_NAME,
  metroCommandDescription,
  {
    action: requiredField(enumField(METRO_ACTION_VALUES)),
    projectRoot: stringField(),
    kind: jsonSchemaField<MetroPrepareOptions['kind']>(stringSchema()),
    publicBaseUrl: stringField(),
    // Operator-owned: the endpoint a bearer token is sent to, and the token
    // itself. Both stay CLI/Node inputs; no model-facing tool schema offers them.
    proxyBaseUrl: operatorField(stringField(), {
      operatorPath:
        'Configure the remote proxy in the remote-config profile or operator config for the process serving these tools.',
    }),
    bearerToken: operatorField(stringField(), {
      envFlagKeys: ['metroBearerToken', 'daemonAuthToken'],
    }),
    bridgeScope: jsonSchemaField<MetroPrepareOptions['bridgeScope']>({
      type: 'object',
      additionalProperties: true,
    }),
    launchUrl: stringField(),
    port: integerField(),
    listenHost: stringField(),
    statusHost: stringField(),
    startupTimeoutMs: integerField(),
    probeTimeoutMs: integerField(),
    reuseExisting: booleanField(),
    installDependenciesIfNeeded: booleanField(),
    runtimeFilePath: stringField(),
    logPath: stringField(),
    metroHost: stringField(),
    metroPort: integerField(),
    bundleUrl: stringField(),
    timeoutMs: integerField(),
  },
);

type MetroInput = { action: 'prepare' | 'reload' } & MetroPrepareOptions & MetroReloadOptions;

const metroCliSchema = {
  usageOverride:
    'metro prepare (--public-base-url <url> | --proxy-base-url <url>) [--project-root <path>] [--port <port>] [--kind auto|react-native|expo|repack]\n  agent-device metro reload [--metro-host <host>] [--metro-port <port>] [--bundle-url <url>]',
  usageFlags: [],
  listUsageOverride: 'metro',
  positionalArgs: ['prepare|reload'],
  allowedFlags: [...new Set([...METRO_RELOAD_FLAGS, ...METRO_PREPARE_FLAGS])],
  // reload reads --probe-timeout-ms as its request timeout, and nothing else prepare reads.
  flagsByAction: {
    prepare: METRO_PREPARE_FLAGS,
    reload: [...METRO_RELOAD_FLAGS, 'metroProbeTimeoutMs'],
  },
} as const satisfies CommandSchemaOverride;

export const metroCliReader: CliReader = (positionals, flags) => {
  const action = (positionals[0] ?? '').toLowerCase();
  if (action !== 'prepare' && action !== 'reload') {
    throw new AppError('INVALID_ARGS', 'metro requires a subcommand: prepare or reload');
  }
  if (action === 'reload') {
    return {
      action,
      metroHost: flags.metroHost,
      metroPort: flags.metroPort,
      bundleUrl: flags.bundleUrl,
      timeoutMs: flags.metroProbeTimeoutMs,
    };
  }
  if (!flags.metroPublicBaseUrl && !flags.metroProxyBaseUrl) {
    throw new AppError(
      'INVALID_ARGS',
      'metro prepare requires --public-base-url <url> or --proxy-base-url <url>.',
    );
  }
  return {
    action,
    projectRoot: flags.metroProjectRoot,
    kind: readMetroPrepareKind(flags.kind),
    port: flags.metroPreparePort,
    listenHost: flags.metroListenHost,
    statusHost: flags.metroStatusHost,
    publicBaseUrl: flags.metroPublicBaseUrl,
    proxyBaseUrl: flags.metroProxyBaseUrl,
    bearerToken: flags.metroBearerToken,
    bridgeScope:
      flags.tenant && flags.runId && flags.leaseId
        ? {
            tenantId: flags.tenant,
            runId: flags.runId,
            leaseId: flags.leaseId,
          }
        : undefined,
    startupTimeoutMs: flags.metroStartupTimeoutMs,
    probeTimeoutMs: flags.metroProbeTimeoutMs,
    reuseExisting: flags.metroNoReuseExisting ? false : undefined,
    installDependenciesIfNeeded: flags.metroNoInstallDeps ? false : undefined,
    runtimeFilePath: flags.metroRuntimeFile,
  };
};

export const metroCommandFacet = defineCommandFacet({
  name: METRO_COMMAND_NAME,
  effect: 'destructive',
  text: {
    summary: 'Prepare the dev server or reload apps',
    searchHint: 'bundler',
    cliDetail:
      "prepare verifies packager-status:running and X-React-Native-Project-Root before publishing a public or proxy address. For local Metro, start the server and run open <app> --metro-port 8085 from the project directory. Android ADB and Limrun iOS forward only that port until close. When Android run-as cannot drop privileges for any app, use port 8081. Use --no-metro-reverse on open for manual routing. reload with no --metro-host/--metro-port/--bundle-url resolves against the dev server this session last bound via metro prepare or open's metro hint flags. When the session never bound one, and the daemon that answered open reported the session's device as one of its own local devices, reload then reads the dev-server address the app itself stored (RCT_jsLocation in the app's preferences; an iOS simulator only) and accepts it when a running dev server there reports a project root that is this project's root or a parent or child of it. Failing that, it probes the ports a local process is listening on for a dev server whose X-React-Native-Project-Root is this project's root or a parent or child of it (a monorepo server reports the repo root), so it never silently reloads a different project's server. Run it from the project's own directory, or pass --metro-port, since a local search matches the working directory. When nothing resolves, reload fails with details.reason 'metro_dev_server_unresolved' naming the address it would have used, instead of calling localhost:8081, which belongs to whichever project owns that port. A session this machine cannot prove hosts its device — a provider device, a device inherited from an earlier request, or an app-less session — skips the local lookups and keeps the default address. Pass an explicit flag to override the session hint for one call. After prepare, reload uses the local server address independently of the public or proxy address given to the device; a fresh open preserves it only when its client-config runtime points to the prepared device server, while explicit reload flags override it. For open or an explicit bundle URL, reload removes a .bundle/.jsbundle/.js entry filename and keeps the remaining path as the server mount, and when the server has no HTTP /reload route (Expo) the reload is broadcast over its /message websocket instead of trusting the app-page fallback. When /reload does not answer in time, the reload is sent over /message, so a server that answers neither can take twice the limit. The binding is cleared when the session closes, and a fresh open without hint flags also clears any leftover binding from a previous same-name session. --kind expo (detected or forced) requests the virtual-entry bundle URL (.expo/.virtual-metro-entry.bundle) instead of index.bundle, since index.bundle 404s/500s against Expo dev servers in monorepos. Dependency install auto-detects the package manager from the nearest yarn.lock/pnpm-lock.yaml/bun.lock/bun.lockb/package-lock.json walking up from --project-root (bounded at the repo root), so Yarn/pnpm workspace monorepos with the lockfile at the repo root do not wrongly fall back to npm install (which fails on workspace: dependency specifiers); if install still fails, pass --no-install-deps when dependencies are already installed (for example via a monorepo root install).",
  },
  metadata: metroCommandMetadata,
  run: async (client, input): Promise<MetroPrepareResult | MetroReloadResult> =>
    input.action === 'prepare'
      ? await client.metro.prepare(toMetroPrepareOptions(input))
      : await client.metro.reload(toMetroReloadOptions(input)),
  cliSchema: metroCliSchema,
  cliReader: metroCliReader,
});

export const metroCommandFamily = defineCommandFamilyFromFacets({
  name: 'metro',
  commands: [metroCommandFacet],
});

function toMetroPrepareOptions(input: MetroInput): MetroPrepareOptions {
  return {
    projectRoot: input.projectRoot,
    kind: input.kind,
    publicBaseUrl: input.publicBaseUrl,
    proxyBaseUrl: input.proxyBaseUrl,
    bearerToken: input.bearerToken,
    bridgeScope: input.bridgeScope ?? metroBridgeScopeFromInput(input),
    port: input.port,
    listenHost: input.listenHost,
    statusHost: input.statusHost,
    startupTimeoutMs: input.startupTimeoutMs,
    probeTimeoutMs: input.probeTimeoutMs,
    reuseExisting: input.reuseExisting,
    installDependenciesIfNeeded: input.installDependenciesIfNeeded,
    runtimeFilePath: input.runtimeFilePath,
  };
}

function metroBridgeScopeFromInput(
  input: MetroInput & {
    tenant?: string;
    runId?: string;
    leaseId?: string;
  },
): MetroPrepareOptions['bridgeScope'] {
  return input.tenant && input.runId && input.leaseId
    ? { tenantId: input.tenant, runId: input.runId, leaseId: input.leaseId }
    : undefined;
}

function toMetroReloadOptions(input: MetroInput): MetroReloadOptions {
  return {
    metroHost: input.metroHost,
    metroPort: input.metroPort,
    bundleUrl: input.bundleUrl,
    timeoutMs: input.timeoutMs,
  };
}
