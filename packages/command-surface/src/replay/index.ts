import type { CommandSchemaOverride } from '@agent-device/command-registry/command-schema';
import type { CommandResultMap } from '@agent-device/command-registry/command-result';
import { defineCommandFacet, defineCommandFamilyFromFacets } from '../family/types.ts';
import type { JsonSchema } from '../command-contract.ts';
import {
  booleanField,
  booleanSchema,
  integerField,
  jsonSchemaField,
  looseObjectSchema,
  numberSchema,
  objectSchema,
  requiredField,
  stringArrayField,
  stringArraySchema,
  stringField,
  stringSchema,
} from '../command-input.ts';
import { defineFieldCommandMetadata } from '../field-command-contract.ts';
import {
  commonInputFromFlags,
  request,
  requiredDaemonString,
  requiredString,
} from '../cli-grammar/common.ts';
import type { AsyncDaemonWriter, CliReader, CommandInput } from '../cli-grammar/types.ts';
import { METRO_RELOAD_FLAGS, REPLAY_FLAGS } from '@agent-device/command-registry/flag-groups';
import { withCommandRuntimeHints } from '../runtime-hints.ts';
import {
  collectReplayShellEnv,
  parseReplayCliEnvEntries,
  readReplayCliEnvEntries,
  resolveReplayFormat,
  type ReplayFormat,
} from '@agent-device/ad-script';
import { loadReplayScriptSourceBundle } from '@agent-device/replay-port/script-source-bundle';
import { discoverReplaySourcePaths } from '@agent-device/replay-port/source-discovery';

const REPLAY_COMMAND_NAME = 'replay';
const TEST_COMMAND_NAME = 'test';

const replayPluginMcpDetail =
  'Native .ad replay and test suites (plugin, install separately). Install on the daemon host. Maestro YAML (plugin, install separately). Install on the client for source collection or export, and on the daemon host for Maestro execution.';

const REPLAY_SHELL_ENV_PREFIX = 'AD_VAR_';

const replayCommandDescription =
  'Run a recorded automation script, including compatible Maestro YAML flows. A script without a terminal close leaves its session active for subsequent automation.';
const testCommandDescription = 'Run one or more replay scripts as a serial test suite';

export const replayCommandMetadata = defineFieldCommandMetadata(
  REPLAY_COMMAND_NAME,
  replayCommandDescription,
  {
    path: requiredField(stringField()),
    update: booleanField(),
    backend: stringField(),
    maestro: booleanField(),
    env: stringArrayField(),
    metroHost: stringField('Metro/debug host hint inherited by replay-opened sessions.'),
    metroPort: integerField('Metro/debug port hint inherited by replay-opened sessions.'),
    bundleUrl: stringField('Bundle URL hint inherited by replay-opened sessions.'),
    // ADR 0012 decision 4 / migration step 5: replay-only resume. Named
    // `resumeFrom`/`resumePlanDigest` (not `from`/`planDigest`) because
    // `from` already means a gesture's `PointInput` on `CommandInput`
    // (shared flat type across every command). `test` deliberately has
    // neither field — it must stay a full, deterministic suite run.
    resumeFrom: integerField(),
    resumePlanDigest: stringField(),
    keepSession: booleanField(
      'Leave the session active by suppressing exactly an authored terminal close in native .ad.',
    ),
    timeoutMs: integerField(
      'Operation wall-clock budget in milliseconds (default 60000). The client allows another 30000 milliseconds for the daemon result.',
    ),
    // ADR 0012 decision 6, R1/R6: arms agent-supervised re-record repair
    // from the first replay attempt; optional string value is the healed
    // script's output path.
    saveScript: jsonSchemaField<boolean | string>({
      oneOf: [booleanSchema(), stringSchema()],
    }),
    // #1258: overwrite an existing --save-script target (arm-time preflight +
    // publish) instead of refusing. Alias: --overwrite.
    force: booleanField(),
    testIme: booleanField(
      'Activate the headless Android test IME for the sessions this replay opens (default on for emulators; opt-in on real devices).',
    ),
  },
);

export const testCommandMetadata = defineFieldCommandMetadata(
  TEST_COMMAND_NAME,
  testCommandDescription,
  {
    paths: requiredField(stringArrayField()),
    update: booleanField(),
    backend: stringField(),
    maestro: booleanField(),
    env: stringArrayField(),
    metroHost: stringField('Metro/debug host hint inherited by each test session.'),
    metroPort: integerField('Metro/debug port hint inherited by each test session.'),
    bundleUrl: stringField('Bundle URL hint inherited by each test session.'),
    failFast: booleanField(),
    timeoutMs: integerField(),
    retries: integerField(),
    recordVideo: booleanField(),
    hideTouches: booleanField(
      'With recordVideo, skip the touch overlay so each attempt exports its raw recording faster.',
    ),
    artifactsDir: stringField(),
    shardAll: integerField(),
    shardSplit: integerField(),
    testIme: booleanField(
      'Activate the headless Android test IME for the sessions each suite attempt opens (default on for emulators; opt-in on real devices).',
    ),
  },
);

/**
 * This family's advertised MCP `outputSchema`s — `ReplayCommandResult` and `ReplaySuiteResult`
 * (`packages/contracts/src/replay.ts`) — keyed by daemon command name and projected into the
 * command map by `command-output-schemas.ts`. Non-strict like every other entry: no
 * `additionalProperties: false`, so additive response fields such as `cost` keep validating.
 */
export const REPLAY_COMMAND_OUTPUT_SCHEMAS = {
  replay: objectSchema(
    {
      replayed: numberSchema(),
      healed: numberSchema(),
      session: stringSchema(),
      sessionActive: booleanSchema(
        'True iff the session is still active — the script had no terminal close.',
      ),
      artifactPaths: stringArraySchema(),
      snapshotDiagnostics: looseObjectSchema(),
      message: stringSchema(),
    },
    ['replayed', 'healed', 'session', 'sessionActive', 'artifactPaths', 'message'],
  ),
  test: objectSchema(
    {
      total: numberSchema(),
      executed: numberSchema(),
      passed: numberSchema(),
      failed: numberSchema(),
      skipped: numberSchema(),
      notRun: numberSchema(),
      durationMs: numberSchema(),
      failures: { type: 'array', items: looseObjectSchema() },
      tests: { type: 'array', items: looseObjectSchema() },
      recordingArtifacts: {
        type: 'array',
        items: objectSchema(
          {
            session: stringSchema(),
            path: stringSchema(),
            fileName: stringSchema(),
            artifactId: stringSchema(),
          },
          ['session'],
        ),
      },
      snapshotDiagnostics: looseObjectSchema(),
    },
    [
      'total',
      'executed',
      'passed',
      'failed',
      'skipped',
      'notRun',
      'durationMs',
      'failures',
      'tests',
    ],
  ),
} satisfies Pick<Record<keyof CommandResultMap, JsonSchema>, 'replay' | 'test'>;

const replayCliSchema = {
  usageOverride: 'replay <path> | replay export <file.ad> [--out <path>]',
  usageFlags: [],
  positionalArgs: ['path'],
  allowsExtraPositionals: true,
  allowedFlags: [
    'replayMaestro',
    ...REPLAY_FLAGS,
    ...METRO_RELOAD_FLAGS,
    'replayFrom',
    'replayPlanDigest',
    'replayKeepSession',
    'timeoutMs',
    'out',
    'saveScript',
    'force',
    'testIme',
  ],
  // ADR 0012 decision 6: on replay, --save-script arms a repair transaction from step 1 (not the
  // open/close authoring lifecycle the shared flag description documents) and the healed script
  // commits on that transaction's own teardown, not on a plain close.
  flagDescriptionOverrides: {
    force: 'Overwrite an existing --save-script target instead of refusing',
    saveScript:
      'Arm a repair transaction from this replay (ADR 0012): recording starts at step 1, and the healed script commits when the repair-armed session tears down (close, close --save-script, or idle-reap). Independent of the open/close authoring arm-on-open. Optional custom output path.',
  },
} as const satisfies CommandSchemaOverride;

const testCliSchema = {
  usageOverride: 'test <path-or-glob>...',
  usageFlags: [],
  listUsageOverride: 'test <path-or-glob>...',
  positionalArgs: ['pathOrGlob'],
  allowsExtraPositionals: true,
  allowedFlags: [
    'replayMaestro',
    ...REPLAY_FLAGS,
    ...METRO_RELOAD_FLAGS,
    'failFast',
    'timeoutMs',
    'retries',
    'recordVideo',
    'hideTouches',
    'artifactsDir',
    'reporter',
    'reportJunit',
    'shardAll',
    'shardSplit',
    'testIme',
  ],
  // A config or env `hideTouches` default is for standalone `record`. Only a typed --hide-touches
  // reaches the suite, so Limrun and web recorders never see a default they refuse.
  explicitOnlyFlags: ['hideTouches'],
} as const satisfies CommandSchemaOverride;

export const replayCliReader: CliReader = (positionals, flags) => ({
  ...commonInputFromFlags(flags),
  path: requiredString(positionals[0], 'replay requires path'),
  update: flags.replayUpdate,
  backend: flags.replayMaestro ? 'maestro' : undefined,
  env: flags.replayEnv,
  metroHost: flags.metroHost,
  metroPort: flags.metroPort,
  bundleUrl: flags.bundleUrl,
  resumeFrom: flags.replayFrom,
  resumePlanDigest: flags.replayPlanDigest,
  keepSession: flags.replayKeepSession,
  timeoutMs: flags.timeoutMs,
  saveScript: flags.saveScript,
  force: flags.force,
  testIme: flags.testIme,
});

export const testCliReader: CliReader = (positionals, flags) => ({
  ...commonInputFromFlags(flags),
  paths: positionals,
  update: flags.replayUpdate,
  backend: flags.replayMaestro ? 'maestro' : undefined,
  env: flags.replayEnv,
  metroHost: flags.metroHost,
  metroPort: flags.metroPort,
  bundleUrl: flags.bundleUrl,
  failFast: flags.failFast,
  timeoutMs: flags.timeoutMs,
  retries: flags.retries,
  recordVideo: flags.recordVideo,
  hideTouches: flags.hideTouches,
  artifactsDir: flags.artifactsDir,
  shardAll: flags.shardAll,
  shardSplit: flags.shardSplit,
  testIme: flags.testIme,
});

export const replayDaemonWriter: AsyncDaemonWriter = async (input, host, deps) => {
  const inputPath = requiredDaemonString(input.path, 'replay requires path');
  const replayBackend = readReplayBackend(input);
  const replayShellEnv = collectReplayClientShellEnv(host.env);
  return request(REPLAY_COMMAND_NAME, [inputPath], {
    ...input,
    replayUpdate: input.update,
    replayBackend,
    replayEnv: input.env,
    replayShellEnv,
    // #1802: the caller owns the flow files, so it reads them here — the same
    // client-collects-local-input move `replayShellEnv` already makes — and
    // the daemon executes only what arrives in this bundle.
    replayScriptSource: await loadReplayScriptSourceBundle({
      hostEnv: host.env,
      resolveReplayBackend: deps?.resolveReplayBackend,
      inputPath,
      cwd: readReplayClientCwd(input, host.cwd),
      replayBackend,
      env: readReplayScriptSourceEnv(
        input,
        replayShellEnv,
        resolveReplayFormat(inputPath, replayBackend),
      ),
    }),
    replayFrom: input.resumeFrom,
    replayPlanDigest: input.resumePlanDigest,
    replayKeepSession: input.keepSession,
    saveScript: input.saveScript,
  });
};

export const testDaemonWriter: AsyncDaemonWriter = async (input, host, deps) => {
  const inputs = input.paths ?? [];
  const replayBackend = readReplayBackend(input);
  const cwd = readReplayClientCwd(input, host.cwd);
  const replayShellEnv = collectReplayClientShellEnv(host.env);
  // #1802: `test` inputs belong to the caller, including expansion and source collection.
  const sourcePaths = discoverReplaySourcePaths({ inputs, cwd, replayBackend });
  const collectSources = async (resolveReplayBackend = deps?.resolveReplayBackend) => {
    const sources = [];
    for (const inputPath of sourcePaths) {
      sources.push(
        await loadReplayScriptSourceBundle({
          hostEnv: host.env,
          resolveReplayBackend,
          inputPath,
          cwd,
          replayBackend,
          env: readReplayScriptSourceEnv(
            input,
            replayShellEnv,
            resolveReplayFormat(inputPath, replayBackend),
          ),
        }),
      );
    }
    return sources;
  };
  const replayScriptSources = sourcePaths.some(
    (inputPath) => resolveReplayFormat(inputPath, replayBackend) === 'maestro',
  )
    ? await (
        await import('@agent-device/replay-port/replay-backend-registry')
      ).withReplayBackend(
        'maestro',
        host,
        (backend) => collectSources(async () => backend),
        deps?.resolveReplayBackend,
      )
    : await collectSources();
  return request(TEST_COMMAND_NAME, inputs, {
    ...stripReplayTestPresentationInput(input),
    replayUpdate: input.update,
    replayBackend,
    replayEnv: input.env,
    replayShellEnv,
    replayScriptSources,
  });
};

export const replayCommandFacet = defineCommandFacet({
  name: REPLAY_COMMAND_NAME,
  effect: 'destructive',
  text: {
    summary: 'Replay a recorded session or Maestro flow (plugin, install separately)',
    searchHint: 'rerun',
    mcpDetail: replayPluginMcpDetail,
    cliDetail:
      'Replay has a 60-second work budget inside a 90-second client timeout; --timeout <ms> sets a work budget of X and client timeout of X + 30000 ms. The running step receives ordinary request cancellation at the budget. When it settles, failure returns details.reason daemon_request_timeout and details.timeoutMs, preserving the failing script path and line. The daemon and other sessions stay available if it responds; an authored close may already have ended its session. A completed replay returns success even if it settles just after the deadline. Cancellation does not prove native device work stopped. A step that ignores cancellation beyond the 30-second margin may cause a transport timeout; an unresponsive daemon retains the client liveness-based reset. Direct test keeps its own timeout behavior. For Maestro YAML compatibility flows, use replay <flow.yaml> --maestro and keep the target binding such as --platform ios on the replay command. A script with no terminal close leaves its session (and daemon) running until you close it or it idle-reaps — no different from a session opened interactively. In .ad headers, use spaces or tabs after context and between fields. Quoted device names can include trailing spaces. Declare platform, target, timeout and retries at most once each, even on a single line. Use decimal digits only for timeout (positive milliseconds) and retries (zero or more). For native .ad scripts, --keep-session suppresses exactly an authored terminal close so you can continue interactively. replay export <file.ad> converts compatible actions to Maestro YAML locally. It warns when a wait --scope cannot be represented; native wait text matches literal substrings, while Maestro text is a full-match regular expression. It also warns when it drops a scroll distance or an --until condition and its --max-passes limit. For an enabled editable field not showing a hint, native wait text matches its identifier or a distinct label, not its typed value or a label that repeats it, as Android may report. Export supports app switches with explicit launchApp.appId targets, deep links (including tel: and mailto:) as openLink, and home as pressKey: Home. Screenshots with compatible --crop-on targets export as cropOn (Maestro 2.2.0 or newer). replay --maestro does not support cropOn yet. Choose an --out file distinct from the input script, or omit --out to print the YAML.',
  },
  metadata: replayCommandMetadata,
  run: (client, input) => client.replay.run(withCommandRuntimeHints(input)),
  cliSchema: replayCliSchema,
  cliReader: replayCliReader,
  daemonWriter: replayDaemonWriter,
});

export const testCommandFacet = defineCommandFacet({
  name: TEST_COMMAND_NAME,
  effect: 'destructive',
  text: {
    summary: 'Run replay test suites (plugin, install separately)',
    searchHint: 'tests',
    mcpDetail: replayPluginMcpDetail,
    cliDetail:
      "Each path or glob must be nonempty. Use 'test .' to search the working directory recursively. Quote globs so test expands them on the machine running the CLI. Patterns such as '@(login|logout).ad' start in the working directory and '~/flows/*.ad' starts in the home directory. Both directory names are treated literally. In .ad headers, use spaces or tabs after context and between fields. Quoted device names can include trailing spaces. Declare platform, target, timeout and retries at most once each, even on a single line. Use decimal digits only for timeout (positive milliseconds) and retries (zero or more). In a remote .ad test, screenshot steps keep portable file names in the attempt directory. The client downloads the suite archive without writing a second copy at each script path. Copied diagnostic artifacts receive numbered filenames when needed to preserve other artifacts, replay sources, timing traces, and attempt manifests. If a remote test --record-video fails before returning a suite result, error.details.recordingArtifacts lists any recording IDs already published. Use the same lease to download them. At every --level, test runs the configured reporters and exits nonzero if any test fails. With --json, the default reporter and both output streams supplied to custom reporters write to stderr so stdout carries only JSON. JUnit totals count reported test cases, including explicit skips. Tests left unstarted after an early stop are omitted. For --reporter junit:<path> and --report-junit <path>, a leading '~/' refers to the home directory on the machine running the CLI. Both options reject a report path that points to a script in the suite, including through a symbolic link or hard link. JUnit reports replace characters forbidden by XML 1.0 with U+FFFD and preserve legal Unicode and whitespace. JSON and other reporters retain the original suite values. If a live reporter hook fails, later reporters still receive the event even when the diagnostic cannot be written. Custom reporter getExitCode hooks must return an integer from 0 to 255 or undefined; the highest valid code wins and cannot lower a failing suite's exit code. A nested test stops after a bounded resource refusal even with --retries; other failures keep their configured retries.",
  },
  metadata: testCommandMetadata,
  run: (client, input) => client.replay.test(withCommandRuntimeHints(input)),
  cliSchema: testCliSchema,
  cliReader: testCliReader,
  daemonWriter: testDaemonWriter,
});

export const replayCommandFamily = defineCommandFamilyFromFacets({
  name: 'replay',
  commands: [replayCommandFacet, testCommandFacet],
});

/**
 * The `${VAR}` values a Maestro `runFlow` include path can be resolved from before the run
 * starts — the same shell (`AD_VAR_*`) and `-e KEY=VALUE` sources the run itself merges into its
 * environment, read here so collection sees what the run will see.
 */
function readReplayScriptSourceEnv(
  input: CommandInput,
  replayShellEnv: Record<string, string>,
  format: ReplayFormat,
): Record<string, string> {
  return {
    ...collectReplayShellEnv(replayShellEnv, format),
    ...parseReplayCliEnvEntries(readReplayCliEnvEntries(input.env), format),
  };
}

function readReplayClientCwd(input: CommandInput, hostCwd: string): string {
  return typeof input.cwd === 'string' && input.cwd.length > 0 ? input.cwd : hostCwd;
}

function readReplayBackend(input: CommandInput): string | undefined {
  return input.backend ?? (input.maestro === true ? 'maestro' : undefined);
}

function stripReplayTestPresentationInput(input: CommandInput): CommandInput {
  const daemonInput = { ...input };
  delete daemonInput.reporter;
  delete daemonInput.reportJunit;
  return daemonInput;
}

function collectReplayClientShellEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string' && key.startsWith(REPLAY_SHELL_ENV_PREFIX)) result[key] = value;
  }
  return result;
}
