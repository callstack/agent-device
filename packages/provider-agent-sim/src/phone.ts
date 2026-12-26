import { devNull } from 'node:os';
import { foregroundOwnerUnprovenError } from '@agent-device/contracts/snapshot-runtime';
import type { Interactor } from '@agent-device/contracts/interactor-types';
import { createUnsupportedInteractor } from '@agent-device/contracts/unsupported-interactor';
import { runCmd } from '@agent-device/host-kit/command';
import { Deadline, pollUntilSettled } from '@agent-device/host-kit/retry';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';

import { createSnapshotReader, parseSnapshot } from './snapshot.ts';

export const PROVIDER = 'agent-sim';

export function selectedPhone(output: string, requested?: string): DeviceInfo {
  const running = output.split(/\r?\n/).flatMap((line) => {
    const [name, state] = line.trim().split(/\s+/);
    return name && state === 'running' && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(name) ? [name] : [];
  });
  const name = requested ?? (running.length === 1 ? running[0] : undefined);
  if (!name || !running.includes(name)) {
    throw new AppError('DEVICE_NOT_FOUND', 'Select one running agent-sim phone.', {
      available: running,
      hint: 'Run agent-sim status and pass --device <name> to connect agent-sim.',
    });
  }
  return {
    platform: 'apple',
    appleOs: 'ios',
    kind: 'simulator',
    target: 'mobile',
    id: PROVIDER + ':' + name,
    name,
    booted: true,
  };
}

function bundleId(app: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9-]*(\.[a-zA-Z0-9-]+)+$/.test(app)) {
    throw new AppError('INVALID_ARGS', 'Use the bundle ID of an installed app with agent-sim.');
  }
  return app;
}

export type Run = (args: string[], signal?: AbortSignal) => Promise<string>;

export function agentSimCommand(env: Readonly<NodeJS.ProcessEnv>): Run {
  return async (args, signal) => {
    const result = await runCmd(PROVIDER, args, {
      env,
      signal,
      timeoutMs: 30_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    return result.stdout;
  };
}

export function phoneInteractor(
  run: Run,
  name: string,
  signal: AbortSignal,
  readSnapshot = createSnapshotReader(),
): Interactor {
  const call = (args: string[], cancel = signal) => run(['--device', name, ...args], cancel);
  async function press(x: number, y: number, duration?: number) {
    if (
      ![x, y].every(Number.isFinite) ||
      Math.min(x, y) < 0 ||
      (duration !== undefined && (!Number.isFinite(duration) || duration < 1))
    ) {
      throw new AppError('INVALID_ARGS', 'Invalid point or hold duration.');
    }
    const hold = duration === undefined ? [] : ['--hold-ms', String(Math.round(duration))];
    await call(['tap', ...hold, String(x), String(y)]);
  }
  return {
    ...createUnsupportedInteractor(PROVIDER),
    async openDevice() {
      selectedPhone(await run(['status'], signal), name);
    },
    async open(app, options) {
      if (
        options?.url ||
        options?.launchConsole ||
        options?.launchArgs?.length ||
        options?.activity
      ) {
        throw new AppError('UNSUPPORTED_OPERATION', 'agent-sim accepts a bundle ID only.');
      }
      await call(['launch', bundleId(app)]);
      return { launchedAppBundleId: app };
    },
    async close(app) {
      await call(['terminate', bundleId(app)]);
    },
    async screenshot(outPath) {
      await call(['screenshot', '--scale', '1', '--out', outPath]);
    },
    async snapshot(options) {
      if (options?.foregroundOwnerProof || options?.attachForegroundOwner) {
        throw foregroundOwnerUnprovenError('agent-sim');
      }
      const capture = options?.signal ? AbortSignal.any([signal, options.signal]) : signal;
      const deadline = Deadline.fromTimeoutMs(10_000);
      const { value } = await pollUntilSettled({
        signal: capture,
        deadline,
        intervalMs: 200,
        probe: async () => {
          if (options?.transient && Date.now() >= options.transient.settleBy) {
            throw new AppError('COMMAND_FAILED', 'The agent-sim observation deadline expired.');
          }
          return parseSnapshot(await call(['snapshot', '--json'], capture), options?.appBundleId);
        },
        settled: (snapshot) => snapshot !== undefined,
      });
      if (!value)
        throw new AppError('COMMAND_FAILED', 'The foreground app has not answered agent-sim.');
      return readSnapshot(value, () =>
        call(['screenshot', '--scale', '1', '--out', devNull], capture),
      );
    },
    tap: (x, y) => press(x, y),
    longPress: (x, y, duration = 600) => press(x, y, duration),
  };
}
