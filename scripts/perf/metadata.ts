import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCmdSync } from '@agent-device/host-kit/command';
import { readGitRevision, readTarget, readToolchain } from '../lib/bench-host.ts';
import { REPO_ROOT, resolveCliArgv, SDK_ENTRY, type PerfConfig } from './config.ts';
import type { ExecutableOrigin, RunMetadata } from './types.ts';

const PACKAGE_NAME = 'agent-device';

type PackageManifest = {
  name?: unknown;
  version?: unknown;
  bin?: Record<string, unknown>;
  exports?: Record<string, { import?: unknown } | undefined>;
};

function readManifest(dir: string): PackageManifest | undefined {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  } catch {
    return undefined;
  }
}

function findPackage(file: string): { root: string; manifest: PackageManifest } | undefined {
  for (let dir = path.dirname(file); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const manifest = readManifest(dir);
    if (manifest?.name === PACKAGE_NAME) return { root: dir, manifest };
  }
  return undefined;
}

function realFile(file: string): string | undefined {
  try {
    return fs.realpathSync(file);
  } catch {
    return undefined;
  }
}

/**
 * Classifies the executable at `entry`. Only the entry that the package publishes counts, so
 * another script inside a package or checkout is `unknown`.
 */
function readExecutableOrigin(
  entry: string,
  publishedEntry: (manifest: PackageManifest) => unknown,
): ExecutableOrigin {
  const file = realFile(entry);
  const owner = file ? findPackage(file) : undefined;
  const published = owner && publishedEntry(owner.manifest);
  if (!owner || typeof published !== 'string') return { kind: 'unknown' };
  if (realFile(path.join(owner.root, published)) !== file) return { kind: 'unknown' };
  const version = typeof owner.manifest.version === 'string' ? owner.manifest.version : undefined;
  if (owner.root.split(path.sep).includes('node_modules')) {
    return { kind: 'installed-package', version };
  }
  if (!fs.existsSync(path.join(owner.root, '.git'))) return { kind: 'unknown' };
  const { commit, dirty } = readGitRevision(owner.root);
  return commit === 'unavailable'
    ? { kind: 'checkout', version }
    : { kind: 'checkout', version, commit, dirty };
}

function readCliOrigin(): ExecutableOrigin {
  const [entry, ...extra] = resolveCliArgv();
  // Extra tokens can be Node flags or wrapper arguments that select other code.
  if (entry === undefined || extra.length > 0) return { kind: 'unknown' };
  // The CLI runs with the repository root as its working directory.
  return readExecutableOrigin(
    path.resolve(REPO_ROOT, entry),
    (manifest) => manifest.bin?.[PACKAGE_NAME],
  );
}

function adb(serial: string, args: string[]): string | undefined {
  try {
    const result = runCmdSync('adb', ['-s', serial, ...args], { allowFailure: true });
    return result.exitCode === 0 ? result.stdout.trim() : undefined;
  } catch {
    return undefined;
  }
}

function emulator(serial: string): RunMetadata['device'] {
  const name = adb(serial, ['emu', 'avd', 'name'])?.split('\n')[0]?.trim();
  const release = adb(serial, ['shell', 'getprop', 'ro.build.version.release']);
  const sdk = adb(serial, ['shell', 'getprop', 'ro.build.version.sdk']);
  return {
    name: name || serial,
    serial,
    runtime: release ? `Android ${release}${sdk ? ` (API ${sdk})` : ''}` : undefined,
  };
}

/** Records what the numbers depend on: source, measured executables, toolchain, host, and device. */
export function collectMetadata(cfg: PerfConfig): RunMetadata {
  const revision = readGitRevision(REPO_ROOT);
  const toolchain = readToolchain();
  const target = cfg.platform === 'ios' ? readTarget(cfg.udid!, cfg.appId, cfg.appPath) : undefined;
  const cpus = os.cpus();
  return {
    commit: revision.commit,
    ref: revision.branch,
    dirty: revision.dirty,
    runId: process.env.GITHUB_RUN_ID,
    runAttempt: process.env.GITHUB_RUN_ATTEMPT,
    agentDeviceVersion: String(readManifest(REPO_ROOT)?.version ?? 'unknown'),
    origin: {
      cli: readCliOrigin(),
      sdk: readExecutableOrigin(SDK_ENTRY, (manifest) => manifest.exports?.['.']?.import),
    },
    host: {
      os: toolchain.os,
      arch: toolchain.arch,
      cpu: cpus[0]?.model ?? 'unknown',
      cores: cpus.length,
      memoryGb: Math.round(os.totalmem() / 1024 ** 3),
    },
    xcode: target ? toolchain.xcode.replaceAll('\n', ' ') : undefined,
    node: toolchain.node,
    device: target
      ? { name: target.name, udid: target.udid, runtime: target.runtime.split('.').pop() }
      : emulator(cfg.serial!),
    fixture: { appId: cfg.appId, appPath: cfg.appPath },
  };
}
