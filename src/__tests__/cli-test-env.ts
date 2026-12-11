import { installWorkspaceReplayPlugins } from '../../scripts/install-workspace-replay-plugins.ts';
import fs from 'node:fs';
import path from 'node:path';
import { mkdtempForTestSync } from '@agent-device/test-kit';

export function installIsolatedCliTestEnv(
  explicitEnv: Record<string, string | undefined> = {},
): () => void {
  const previousEnv = new Map<string, string | undefined>();
  const explicitKeys = new Set(Object.keys(explicitEnv));
  const tempRoot = mkdtempForTestSync('agent-device-cli-env-');
  const tempHome = path.join(tempRoot, 'home');
  fs.mkdirSync(path.join(tempHome, '.agent-device'), { recursive: true });

  for (const key of Object.keys(process.env)) {
    if (!key.startsWith('AGENT_DEVICE_') || explicitKeys.has(key)) continue;
    previousEnv.set(key, process.env[key]);
    delete process.env[key];
  }

  if (!explicitKeys.has('HOME')) {
    previousEnv.set('HOME', process.env.HOME);
    process.env.HOME = tempHome;
  }

  prependFailingNpm(tempRoot, explicitKeys, previousEnv);

  for (const [key, value] of Object.entries(explicitEnv)) {
    if (!previousEnv.has(key)) {
      previousEnv.set(key, process.env[key]);
    }
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  if (!explicitKeys.has('AGENT_DEVICE_HOME') && !explicitKeys.has('HOME')) {
    if (!previousEnv.has('AGENT_DEVICE_HOME'))
      previousEnv.set('AGENT_DEVICE_HOME', process.env.AGENT_DEVICE_HOME);
    process.env.AGENT_DEVICE_HOME = path.join(tempRoot, 'plugins');
    installWorkspaceReplayPlugins(process.env, true);
  }

  return () => {
    for (const [key, value] of previousEnv.entries()) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  };
}

/**
 * Unless the test sets PATH, puts an `npm` that fails at once first on it, so a CLI test never
 * reaches the npm registry.
 * `connect cloud` installs the DeviceRouter vendor plugins when one is missing, and continues
 * without them when that install fails.
 */
function prependFailingNpm(
  tempRoot: string,
  explicitKeys: ReadonlySet<string>,
  previousEnv: Map<string, string | undefined>,
): void {
  if (explicitKeys.has('PATH')) return;
  const bin = path.join(tempRoot, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'npm'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  previousEnv.set('PATH', process.env.PATH);
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ''}`;
}

export function installedReplayCliTestEnv(): Record<string, string> {
  const env = { AGENT_DEVICE_HOME: mkdtempForTestSync('agent-device-cli-replay-') };
  installWorkspaceReplayPlugins(env, true);
  return env;
}
