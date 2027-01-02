import fs from 'node:fs';
import path from 'node:path';
import { AppError } from '@agent-device/kernel/errors';
import {
  emitDiagnostic,
  hostEnvironment,
  publishFileSync,
  requireExecSuccess,
  runAppleToolCommand,
} from './host.ts';

/** The xctestrun plist spells environment blocks as fully defined string maps. */
type EnvMap = Record<string, string>;

const RUNNER_MAX_LIFETIME_ENV = 'AGENT_DEVICE_RUNNER_MAX_LIFETIME_SECONDS';
const MAX_RUNNER_LIFETIME_SECONDS = 0xffffffff;

/** Validate the daemon override before writing the runner's session environment. */
export function runnerLifetimeEnv(): EnvMap {
  const raw = hostEnvironment().env[RUNNER_MAX_LIFETIME_ENV];
  if (raw === undefined) return {};
  const seconds = Number(raw);
  if (
    raw !== raw.trim() ||
    !/^\+?[0-9]+$/.test(raw) ||
    !Number.isInteger(seconds) ||
    seconds > MAX_RUNNER_LIFETIME_SECONDS
  ) {
    emitDiagnostic({
      level: 'warn',
      phase: 'runner_lifetime_invalid',
      data: {
        variable: RUNNER_MAX_LIFETIME_ENV,
        reason: 'expected_uint32_seconds',
        defaultSeconds: 86400,
      },
    });
    return { [RUNNER_MAX_LIFETIME_ENV]: '86400' };
  }
  return { [RUNNER_MAX_LIFETIME_ENV]: String(seconds) };
}

/**
 * The name of the per-session `.xctestrun` a runner launch is started with, and the patterns that
 * find that launch again by name.
 *
 * The name reaches `xcodebuild`'s argv as `-xctestrun <dir>/<name>.xctestrun`, and runner cleanup
 * selects the live launch by matching that argv with `pkill -f`: a daemon kills the launches it
 * started itself, and a daemon reclaiming a lease kills another daemon's. The name is therefore a
 * durable process-identity contract, not a scratch filename: renaming the stem orphans the
 * xcodebuilds an earlier version started.
 */
const RUNNER_SESSION_XCTESTRUN_STEM = 'AgentDeviceRunner.env';

/** First field of the session suffix; {@link prepareXctestrunWithEnv} joins it to the stem. */
const SESSION_FIELD_PREFIX = 'session';

/**
 * Builds the suffix the session writes after the stem: `session-<deviceId>-<ownerToken>-<port>`.
 * Cleanup matches on that exact field order, and the sanitization is what keeps a device id holding
 * a path separator from naming a file the matcher can never select.
 */
export function buildRunnerSessionXctestrunSuffix(
  params: Readonly<{ deviceId: string; ownerToken: string; port: number }>,
): string {
  return sanitizeRunnerSessionNameField(
    `${SESSION_FIELD_PREFIX}-${params.deviceId}-${params.ownerToken}-${params.port}`,
  );
}

/**
 * The `pkill -f` pattern selecting the launch a lease describes, from the xctestrun path that lease
 * recorded. The basename is what the launch carries in argv, so a lease that no longer spells its
 * own name — a detached lease rewrites `ownerToken` — still selects exactly the launch it started.
 *
 * Returns `undefined` when the recorded path does not name a runner session artifact: such a
 * basename could be any short string, and a pattern that loose would signal unrelated xcodebuilds.
 */
export function buildRunnerSessionXctestrunPathCleanupPattern(
  xctestrunPath: string,
): string | undefined {
  const basename = path.basename(xctestrunPath);
  if (!basename.startsWith(`${RUNNER_SESSION_XCTESTRUN_STEM}.`)) return undefined;
  return escapeForExtendedRegex(basename);
}

/** Characters a session name may carry; anything else is flattened, as the filesystem does. */
function sanitizeRunnerSessionNameField(value: string): string {
  return value.replaceAll(/[^a-zA-Z0-9._-]/g, '_');
}

function escapeForExtendedRegex(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

type XctestrunTarget = {
  TestBundlePath?: unknown;
  EnvironmentVariables?: EnvMap;
  [key: string]: unknown;
};
type XctestrunConfig = {
  TestTargets?: unknown;
  [key: string]: unknown;
};
type XctestrunPlist = {
  TestConfigurations?: unknown;
  [key: string]: unknown;
};
type XctestrunTargetVisitOptions = {
  requireTestBundlePath?: boolean;
};
type XctestrunEnvOptions = {
  iosXctestEnvDir?: string;
};

/**
 * Writes the session xctestrun. `runnerEnv` lands in each test target's `EnvironmentVariables`, the
 * environment of the runner process alone: the app under test never sees it.
 */
export async function prepareXctestrunWithEnv(
  xctestrunPath: string,
  runnerEnv: EnvMap,
  suffix: string,
  options: XctestrunEnvOptions = {},
): Promise<{ xctestrunPath: string; jsonPath: string }> {
  const configuredEnvDir = options.iosXctestEnvDir?.trim();
  const dir = configuredEnvDir ? path.resolve(configuredEnvDir) : path.dirname(xctestrunPath);
  fs.mkdirSync(dir, { recursive: true });
  const safeSuffix = sanitizeRunnerSessionNameField(suffix);
  const tmpJsonPath = path.join(dir, `${RUNNER_SESSION_XCTESTRUN_STEM}.${safeSuffix}.json`);
  const tmpXctestrunPath = path.join(
    dir,
    `${RUNNER_SESSION_XCTESTRUN_STEM}.${safeSuffix}.xctestrun`,
  );
  const parsed = await readXctestrunPlist(xctestrunPath);

  visitXctestrunTargets(parsed, (target) => {
    target.EnvironmentVariables = { ...target.EnvironmentVariables, ...runnerEnv };
  });
  // Xcode re-synthesizes these keys from its own defaults, not the test plan: building this
  // runner's plan (which sets keepNever) still yields SystemAttachmentLifetime=deleteOnSuccess on
  // Xcode 26.2 and 27.1, so a launch that skipped this rewrite would keep a screenshot per test.
  applyRunnerXctestrunCapturePolicy(parsed);
  await writeXctestrunPlist(parsed, tmpJsonPath, tmpXctestrunPath);

  return { xctestrunPath: tmpXctestrunPath, jsonPath: tmpJsonPath };
}

async function readXctestrunPlist(xctestrunPath: string): Promise<XctestrunPlist> {
  const jsonResult = await runAppleToolCommand(
    'plutil',
    ['-convert', 'json', '-o', '-', xctestrunPath],
    {
      allowFailure: true,
    },
  );
  if (jsonResult.exitCode !== 0 || !jsonResult.stdout.trim()) {
    throw new AppError('COMMAND_FAILED', 'Failed to read xctestrun plist', {
      xctestrunPath,
      stderr: jsonResult.stderr,
    });
  }

  try {
    const raw: unknown = JSON.parse(jsonResult.stdout);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('Root must be an object');
    }
    return raw as XctestrunPlist;
  } catch (error) {
    throw new AppError('COMMAND_FAILED', 'Failed to parse xctestrun JSON', {
      xctestrunPath,
      error: String(error),
    });
  }
}

/** Both files may carry the runner's listener token, so they are owner-only from creation. */
async function writeXctestrunPlist(
  parsed: XctestrunPlist,
  tmpJsonPath: string,
  tmpXctestrunPath: string,
): Promise<void> {
  publishFileSync({
    destination: tmpJsonPath,
    contents: JSON.stringify(parsed, null, 2),
    mode: 0o600,
  });
  const xml = requireExecSuccess(
    await runAppleToolCommand('plutil', ['-convert', 'xml1', '-o', '-', tmpJsonPath], {
      allowFailure: true,
    }),
    'Failed to write xctestrun plist',
    { tmpXctestrunPath },
  );
  publishFileSync({ destination: tmpXctestrunPath, contents: xml.stdout, mode: 0o600 });
}

function applyRunnerXctestrunCapturePolicy(parsed: XctestrunPlist): void {
  visitXctestrunTargets(
    parsed,
    (target) => Object.assign(target, RUNNER_XCTESTRUN_CAPTURE_OPTIONS),
    { requireTestBundlePath: true },
  );
}

function visitXctestrunTargets(
  parsed: XctestrunPlist,
  visit: (target: XctestrunTarget) => void,
  options: XctestrunTargetVisitOptions = {},
): void {
  const configs = parsed.TestConfigurations;
  if (Array.isArray(configs)) {
    for (const config of configs as XctestrunConfig[]) {
      if (!config || typeof config !== 'object') continue;
      visitTargets(config.TestTargets, visit, options);
    }
  }

  for (const value of Object.values(parsed)) {
    const target = toXctestrunTarget(value, { requireTestBundlePath: true });
    if (target) visit(target);
  }
}

function visitTargets(
  targets: unknown,
  visit: (target: XctestrunTarget) => void,
  options: XctestrunTargetVisitOptions,
): void {
  if (!Array.isArray(targets)) return;
  for (const target of targets) {
    const parsed = toXctestrunTarget(target, options);
    if (parsed) visit(parsed);
  }
}

function toXctestrunTarget(
  value: unknown,
  options: XctestrunTargetVisitOptions,
): XctestrunTarget | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const target = value as XctestrunTarget;
  if (options.requireTestBundlePath && !target.TestBundlePath) return null;
  return target;
}

export const RUNNER_XCTESTRUN_CAPTURE_OPTIONS = {
  PreferredScreenCaptureFormat: 'screenshots',
  SystemAttachmentLifetime: 'keepNever',
  UserAttachmentLifetime: 'keepNever',
} as const;
