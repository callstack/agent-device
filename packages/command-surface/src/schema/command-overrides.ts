import type { CommandName } from '../command-metadata.ts';
import { listCommandFamilyCliSchemas } from '../family/registry.ts';
import type { LocalCliCommandName } from '@agent-device/command-registry/catalog';
import type { CommandSchema } from '@agent-device/command-registry/command-schema';
import {
  COMMON_COMMAND_SUPPORTED_FLAG_KEYS,
  CONNECT_METRO_HINT_FLAGS,
  LEASE_DEVICE_SPEC_FLAGS,
  METRO_PREPARE_FLAGS,
  PROVIDER_PROFILE_FLAG_KEYS,
} from '@agent-device/command-registry/flag-groups';

type SchemaOnlyCliCommandName = Exclude<LocalCliCommandName, CommandName>;

const BUILD_FLAGS = [
  'platform',
  'builder',
  'scheme',
  'configuration',
  'xcodeVersion',
  'maxBuildMinutes',
  'buildKeyEnv',
  'maxUsd',
  'sendSource',
  'sendFile',
  'buildEnv',
] as const;

const CONNECT_ALLOWED_FLAGS = [
  'target',
  'remoteConfig',
  'daemonBaseUrl',
  'tenant',
  'runId',
  'leaseId',
  'leaseBackend',
  ...PROVIDER_PROFILE_FLAG_KEYS,
  ...LEASE_DEVICE_SPEC_FLAGS,
  'force',
  'noLogin',
  'vendor',
  'maxMinutes',
  'maxUsd',
  'appUrl',
  'needs',
  'showViewer',
] as const;

const CONNECT_SUPPORTED_FLAGS = [
  'stateDir',
  'daemonAuthToken',
  'session',
  'platform',
  'device',
  ...METRO_PREPARE_FLAGS,
  ...CONNECT_METRO_HINT_FLAGS,
  'launchUrl',
] as const;

const SCHEMA_ONLY_CLI_COMMAND_SCHEMAS = {
  build: {
    text: {
      summary: 'Preview sources or request an iOS build',
      description:
        'Build an iOS app in the cloud with your DeviceRouter login or key: first run agent-device build --platform ios, then the command it prints. Only accounts with builds enabled can use it. The first command is a preview: it shows the files, who pays, the most the build can cost and the next command, and sends DeviceRouter only the platform. The next command adds --send-source and --max-usd with the quoted maximum. It sends the source, builds, downloads the app, then installs and opens it. A build that can cost more than --max-usd does not start. A React Native or Expo app is a release build unless you add --configuration debug, which needs Metro running to open. A build uses the default Xcode of the build machine. --xcode <version> selects another one that is installed there: 27 picks the newest release of that major, 27.1 is exact. To build with your own provider account instead, add --builder, --scheme, --build-key-env and --max-build-minutes. Stage tracked working files from the Git repository, including edits and tracked files that match ignore rules. Show edited and explicitly included files, tracked omissions, the count of omitted nonignored untracked files and totals. Use --json for the full list. A preview with --builder stays offline. The secret check uses file names only. Before upload, the CLI says whether it will install the app. A selected target, session, saved connection or lease requires a booted iOS simulator with install, open and snapshot. With no selection, build uses a booted iPhone or iPad simulator. If several are booted, select one. If none are booted, build saves the app and prints an install command (built). For hosted devices, build first, then connect and install. When installing, the app must open with a successful first snapshot. On simulators with prepare, the runner must also confirm the app in the foreground (confirmed). Other simulators report opened without foreground confirmation. The CLI renews an existing daemon lease during the build. Vendor idle limits still apply. If the lease ends, disconnect, connect again and install the saved download. While the builder runs, Ctrl-C waits up to 10 seconds for cancellation confirmation. Press it again to stop waiting. If install or verification fails, retry with the printed install command and saved file. With your own account, the vendor enforces --max-build-minutes on the build even if contact is lost. Queueing and preparation may add time. Only on a saved connect cloud session, the CLI sends a build receipt with a random attempt ID, builder and version, CLI version, platform, configuration, outcome, total and stage times and, when applicable, failed stage and reason code, excluding project names, paths, file names, bundle IDs, schemes, messages, vendor job IDs and keys. Set AGENT_DEVICE_NO_CLOUD_RECEIPTS=1 to disable build and readiness receipts.',
      cliDetail:
        'Before checking the simulator, build restores the lease for an existing cloud booking. It never books a new device. If the selected name or UDID does not match the booked device, the build stops before upload. Omit --ios-simulator-device-set for cloud bookings. Git filters other than lfs, ident, --skip-worktree and --assume-unchanged can hide local changes. The preview omits these files (hidden-edits) or marks them edited if included. Use --send-file once per hidden, untracked or sensitive file to include it. Paths start at the repository root. Use --env <name> once per environment variable that the build needs, for example --env GITHUB_TOKEN. It takes names only and reads the values from the environment of this command. The values go to the build provider, and every script in the build can read them, including scripts from packages. Sensitive names include .env, .env.*, .envrc, *.env, credentials.json, .npmrc, .netrc, id_rsa, id_ecdsa, id_ed25519 and files ending in .pem, .key, .p8, .p12, .pfx, .mobileprovision, .keystore or .jks. A link needs a staged target. External links, submodules and Git LFS pointers stop the preview.',
    },
    allowedFlags: BUILD_FLAGS,
    explicitOnlyFlags: BUILD_FLAGS,
    supportedFlags: COMMON_COMMAND_SUPPORTED_FLAG_KEYS,
  },
  plugins: {
    text: {
      summary: 'Manage installed provider plugins',
      description:
        'Install, list, update, or remove plugins in AGENT_DEVICE_HOME (default ~/.agent-device). A bare first-party package name selects the running CLI version, and the first eligible command after a CLI upgrade or downgrade moves it to the new version. Use @version or @tag to choose a release explicitly. Changes take effect after restarting the local daemon. list works offline. If a daemon is running for --state-dir, every action also reports its plugins, including dormant and failed claims. Use --json for the full inventory. For a local tarball, use a path starting with ./ or ../, or an absolute path.',
    },
    usageOverride:
      'plugins list|add <package[@version]|path.tgz>|update <package>|remove <package> [--state-dir <path>]',
    listUsageOverride: 'plugins',
    positionalArgs: ['list|add|update|remove', 'package-or-path?'],
    supportedFlags: ['stateDir'],
  },
  cdp: {
    text: {
      summary: 'Inspect CDP targets, JS heap, and leaks',
      description:
        'Run CDP commands for React Native diagnostics, JS heap usage, heap snapshots, and leak analysis',
    },
    usageOverride: 'cdp [...args]',
    listUsageOverride: 'cdp',
    positionalArgs: ['args?'],
    allowsExtraPositionals: true,
    supportedFlags: COMMON_COMMAND_SUPPORTED_FLAG_KEYS,
  },
  auth: {
    text: {
      summary: 'Manage cloud login state',
      description:
        'Manage cloud login state used by remote daemon and cloud device workflows. login keeps a stored, unexpired CLI session for the configured cloud and reports it; use --force to sign in again. logout removes the local login first, then tries to end the cloud session. Revoking the login ends all devices booked with it. If logout cannot end the session, revoke it in the cloud dashboard.',
    },
    usageOverride: 'auth status|login [--force]|logout',
    listUsageOverride: 'auth',
    positionalArgs: ['status|login|logout'],
    allowedFlags: ['force'],
    usageFlags: [],
    flagsByAction: { status: [], login: ['force'], logout: [] },
    flagDescriptionOverrides: {
      force: 'Sign in again over a valid CLI session',
    },
    supportedFlags: ['stateDir'],
    // A config or env default must not skip a stored session: only a typed --force signs in again.
    explicitOnlyFlags: ['force'],
  },
  daemon: {
    text: {
      summary: 'Stop a local daemon or show the providers it registered',
      description:
        'stop stops a local daemon after verifying its PID/start-time identity. Use --clean to remove retained Apple runner processes and leases owned by that daemon. status reads the daemon record without contacting the daemon and lists every provider plugin it registered, built in or installed, with the reason any plugin failed to register. Use --json for structured results.',
    },
    usageOverride:
      'daemon stop [--clean] [--state-dir <path>] | daemon status [--state-dir <path>]',
    usageFlags: [],
    listUsageOverride: 'daemon stop|status',
    positionalArgs: ['stop|status'],
    allowedFlags: ['clean'],
    flagsByAction: { stop: ['clean'], status: [] },
    supportedFlags: ['stateDir'],
  },
  device: {
    text: {
      summary: 'Inspect and recover enforced local device ownership without a daemon',
      description:
        'Inspect enforced host-local device ownership claims without starting or contacting a daemon; status --stale only inspects proven-stale claims. release --stale settles a reclaimable owner (its process exited, or a newer daemon replaced it, even if the replaced daemon still runs) through exact-owner resource reconciliation and clears its claim last — every other owner is refused. An Android screen recording that owner left also settles once its device has completed a later boot, with credential storage unlocked, and no longer holds it. Automatic reclamation still occurs during open and daemon startup.',
    },
    usageOverride:
      'device status|release [--platform <platform>] [--udid <udid>] [--serial <serial>]',
    listUsageOverride: 'device status',
    positionalArgs: ['status|release'],
    allowedFlags: ['stale'],
    supportedFlags: ['platform', 'device', 'udid', 'serial'],
    explicitOnlyFlags: ['platform', 'device', 'udid', 'serial'],
  },
  connect: {
    text: {
      summary: 'Configure remote or provider state',
      description:
        'List cloud offerings or start a hosted session with a CLI login or AGENT_DEVICE_CLOUD_API_KEY. After sign-in, connect cloud installs the DeviceRouter vendor plugins (@agent-device/router) whenever one is missing. If that install fails, it prints the plugins add command to run on stderr and books from the providers it has. For a custom cloud API, set AGENT_DEVICE_CLOUD_API_KEY_ORIGIN to the same origin as AGENT_DEVICE_CLOUD_BASE_URL. Use AGENT_DEVICE_DAEMON_AUTH_TOKEN for direct remote daemon connections. Direct providers validate credentials and resources before saving state and print any preparation needed before open.',
    },
    usageOverride:
      'connect [cloud] list [--platform ios|android|harmonyos] [--form <form>] [--device <model>] [--os <version>] [--vendor <id>] [--live] [--json] | connect cloud [--platform ios|android|harmonyos] [--vendor <id>] [--max-minutes <minutes>] [--max-usd <decimal>] [--app-url <url>] [--needs <capability,...>] [--device <model>] [--os <version>] [--show-viewer] | connect [provider] [--target <target>] [--remote-config <path>] [--daemon-base-url <url>] [--tenant <id>] [--run-id <id>] [--lease-id <id>] [--lease-backend <backend>] [--force] [--no-login]',
    usageFlags: [],
    listUsageOverride: 'connect',
    positionalArgs: ['provider?|list'],
    allowedFlags: CONNECT_ALLOWED_FLAGS,
    supportedFlags: [...CONNECT_SUPPORTED_FLAGS, 'live', 'form'],
    explicitOnlyFlags: ['target'],
    flagDescriptionOverrides: { force: 'Replace an active connection' },
  },
  connection: {
    text: {
      summary: 'Inspect a saved connection or hosted session cost',
      description:
        'Read local state with status. Use cost with the cloud session ID and original cloud account to read a receipt, including after disconnect.',
    },
    usageOverride: 'connection status | connection cost <cloud-session-id>',
    listUsageOverride: 'connection',
    positionalArgs: ['status|cost', '[cloud-session-id]'],
    supportedFlags: ['remoteConfig', 'stateDir', 'session'],
  },
  disconnect: {
    text: {
      summary: 'Clear remote connection state and release leases',
      description:
        'Disconnect remote daemon state, stop owned Metro companion, and release lease. Hosted sessions report the cost when available. A pending stop waits up to two minutes and keeps the connection for retry. With --all, it releases every connection saved in the state directory at the same time, and exits 1 if a release failed or is still pending',
    },
    listUsageOverride: 'disconnect',
    allowedFlags: ['shutdown', 'forget', 'disconnectAll'],
    explicitOnlyFlags: ['forget', 'disconnectAll'],
    supportedFlags: ['remoteConfig', 'stateDir', 'session', 'daemonAuthToken'],
  },
  mcp: {
    text: {
      summary: 'Start MCP server',
      description:
        'Start the official stdio MCP server. It exposes command tools backed by the agent-device client. Tool results are compact text by default; a non-default AGENT_DEVICE_RESPONSE_LEVEL or AGENT_DEVICE_COST returns JSON text. With --structured, tools also advertise output schemas and return structuredContent, including errors, for clients that read results as data. It accepts no other flags or arguments besides --structured, --help, and --version; configure it with AGENT_DEVICE_* environment variables or AGENT_DEVICE_CONFIG.',
    },
    allowedFlags: ['mcpStructured'],
  },
  proxy: {
    text: {
      summary: 'Expose a local daemon through an HTTP tunnel',
      description:
        'Expose the local daemon HTTP contract through a tunnel-friendly reverse proxy.\n\nRun this on the host that has access to simulators/devices, expose the printed local proxy URL through a tunnel, then point another machine at the tunnel URL with connect proxy.\n\nThe proxy starts or reuses a local HTTP daemon, accepts /health, /rpc, /upload and resumable /upload/* routes, and /artifacts plus /artifacts/*, and also accepts the same routes under /agent-device/*. Health is unauthenticated for reachability probes. Other routes require the generated bearer token printed at startup, or the explicit --daemon-auth-token value when provided. The proxy rewrites authorized client requests to the upstream daemon token instead of exposing the local daemon token.\n\nFor a TLS-terminated tunnel, set --public-origin to the public HTTP(S) origin, for example --public-origin https://public.example:8443. Forwarded and X-Forwarded-* headers do not select upload ticket origins. For an ephemeral tunnel, obtain its public name first, then configure and restart the proxy. Without a fixed origin, Node uses the actual socket scheme and validated Host.\n\nUse the /agent-device base path when connecting through cloudflared, ngrok, or another shared origin. Treat the bearer token as a secret; anyone with it can control the proxied daemon. This direct proxy flow does not use agent-device auth.\n\nRemote captures write generated artifacts on the daemon. Screenshot, performance, and trace paths select downloads on the client; they never select host files. A remote recording downloads to the path named by the record stop request, or otherwise to the working directory with a warning. Direct RPC callers download returned artifact IDs through /artifacts/<id>. Remote requests ignore client cwd and refuse host tooling paths and --launch-console. A fresh open --save-script=<path> arms recording; after each recorded action the client refreshes that caller file, and close writes the final script there. Remote session save-script, close/replay --save-script, and --save-script in batch steps remain refused.\n\nExamples:\n  cloudflared tunnel --url http://127.0.0.1:4310\n  agent-device proxy --port 4310 --public-origin https://example.trycloudflare.com\n  agent-device connect proxy --daemon-base-url https://example.trycloudflare.com/agent-device --daemon-auth-token <token>',
    },
    listUsageOverride: 'proxy',
    allowedFlags: ['proxyHost', 'proxyPort', 'publicOrigin', 'daemonAuthToken', 'stateDir'],
  },
  takeover: {
    text: {
      summary: 'Pause agent interactions while a person controls a device',
      description:
        'Temporarily hand control of a device to a person. The foreground command pauses state-changing agent commands on the active remote lease device, renews the hold until Ctrl+C, and then releases it. Read-only diagnostics remain available. It uses the active connection and --session, with normal tenant and lease admission. status lists the holds the admitted lease can see. release removes a hold owned by the admitted lease. hold pins the device of the admitted lease for a script: device mutations served by that lease refuse with DEVICE_IN_USE until the TTL passes or release removes the hold, and reads keep working. The hold takes backend, provider and device identity only from the admitted lease. While it is active, device mutations and allocation from any device-scoped lease this daemon serves for that device refuse with DEVICE_IN_USE (human_control_active), and reads keep working. Holds do not survive daemon restart; re-establish them after reconnecting. Local takeover without a remote device lease is not supported.',
    },
    usageOverride: 'takeover [status | hold | release <hold-id>] [--session <name>]',
    listUsageOverride: 'takeover [status|hold|release]',
    positionalArgs: ['status|hold|release?', 'hold-id?'],
    flagsByAction: {
      hold: ['reason', 'ttlMs', 'session', 'tenant', 'runId', 'leaseId'],
      status: ['session', 'tenant', 'runId', 'leaseId', 'sessionIsolation', 'daemonTransport'],
      release: ['session', 'tenant', 'runId', 'leaseId', 'sessionIsolation', 'daemonTransport'],
    },
    supportedFlags: [
      'stateDir',
      'session',
      'remoteConfig',
      'daemonBaseUrl',
      'daemonAuthToken',
      'daemonTransport',
      'tenant',
      'runId',
      'leaseId',
      'leaseBackend',
      'sessionIsolation',
      'reason',
      'ttlMs',
    ],
  },
  'react-devtools': {
    text: {
      summary: 'React Native components, props/state/hooks, and render profiling',
      description:
        'Inspect React Native components and profile their renders through the Metro dev server',
    },
    usageOverride:
      'react-devtools tree [@ref|Name]|find <Name>|inspect <@ref|Name>|errors|profile start|stop|report [Component]|commit [N]',
    listUsageOverride: 'react-devtools',
    positionalArgs: ['args?'],
    allowsExtraPositionals: true,
    supportedFlags: COMMON_COMMAND_SUPPORTED_FLAG_KEYS,
  },
  web: {
    text: {
      summary: 'Manage web automation backend',
      description:
        'Install and inspect the managed web automation backend used by --platform web.\n\nFirst-run flow:\n  agent-device web setup\n  agent-device open "https://example.com" --platform web\n  agent-device snapshot -i --platform web\n  agent-device close --platform web\n\nRuntime web commands do not install the backend implicitly. If the managed backend is missing, run agent-device web setup. The backend is resolved only from the managed install in the effective agent-device state dir.\n\nUse web setup to install or reuse the pinned backend. Use web doctor after setup to verify browser backend health. Set AGENT_BROWSER_CDP to a browser port or WebSocket URL before setup to install only the backend for an existing browser. Set it in the daemon environment for web commands too. Run setup with AGENT_BROWSER_CDP unset to add Chrome later. In attach-only mode, web doctor checks the backend executable and that AGENT_BROWSER_CDP is set.',
    },
    usageOverride: 'web setup | web doctor',
    listUsageOverride: 'web setup|doctor',
    positionalArgs: ['setup|doctor'],
    supportedFlags: ['stateDir'],
  },
} as const satisfies Record<SchemaOnlyCliCommandName, CommandSchema>;

// Facet schemas are complete: `defineCommandFacet` attaches the resolved text to every one.
const CLI_COMMAND_OVERRIDES = listCommandFamilyCliSchemas() as Partial<
  Record<CommandName, CommandSchema>
>;

export function getSchemaOnlyCliCommandSchema(command: string): CommandSchema | undefined {
  return Object.hasOwn(SCHEMA_ONLY_CLI_COMMAND_SCHEMAS, command)
    ? SCHEMA_ONLY_CLI_COMMAND_SCHEMAS[command as keyof typeof SCHEMA_ONLY_CLI_COMMAND_SCHEMAS]
    : undefined;
}

export function getCliCommandOverride(command: string): CommandSchema | undefined {
  return Object.hasOwn(CLI_COMMAND_OVERRIDES, command)
    ? CLI_COMMAND_OVERRIDES[command as keyof typeof CLI_COMMAND_OVERRIDES]
    : undefined;
}
