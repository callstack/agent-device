import type { ManagedWebBackendStatus } from '@agent-device/contracts/managed-web-backend';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import { AppError } from '@agent-device/kernel/errors';
import type { CliFlags } from '@agent-device/contracts/command';
import { printJson } from '../../commands/output/json.ts';
import { createManagedWebBackend } from '../../platform-runtime-managed-web-backend.ts';
import { writeStdout } from '../process-exit.ts';

const managedWebBackendFor = (host: HostEnvironment) => createManagedWebBackend(host);

type PublicAgentBrowserToolStatus = Omit<ManagedWebBackendStatus, 'socketDir'>;

export async function runWebCommand(
  positionals: string[],
  options: { flags: CliFlags; stateDir: string; host: HostEnvironment },
): Promise<number> {
  const managedWebBackend = managedWebBackendFor(options.host);
  const action = positionals[0];
  switch (action) {
    case 'setup': {
      printWebSetupStart(options.flags.json);
      const status = await managedWebBackend.setup({
        stateDir: options.stateDir,
      });
      printWebSetupResult(options.flags.json, status);
      return 0;
    }
    case 'doctor': {
      const result = await managedWebBackend.doctor({
        stateDir: options.stateDir,
      });
      const healthyMessage =
        result.status.browserMode === 'attach-only'
          ? 'Attach-only backend is runnable and AGENT_BROWSER_CDP is configured.'
          : 'Web backend is healthy.';
      printWebResult(
        options.flags.json,
        result.exitCode === 0 ? healthyMessage : 'Web backend doctor reported issues.',
        result,
      );
      return result.exitCode;
    }
    default:
      throw new AppError('INVALID_ARGS', 'web requires setup or doctor');
  }
}

function printWebSetupStart(json: boolean | undefined): void {
  if (json) return;
  writeStdout('Setting up managed agent-browser backend (downloads if needed)...\n');
}

function printWebSetupResult(json: boolean | undefined, status: ManagedWebBackendStatus): void {
  if (json) {
    printJson({ success: true, data: { status: toPublicAgentBrowserToolStatus(status) } });
    return;
  }
  const message =
    status.browserMode === 'attach-only'
      ? 'Attach-only web backend installed.'
      : 'Managed web backend installed.';
  writeStdout(`${message}\nagent-browser available at: ${status.binaryPath}\n`);
}

function printWebResult(json: boolean | undefined, message: string, data: Record<string, unknown>) {
  if (json) {
    printJson({ success: true, data: toPublicWebResult(data) });
    return;
  }
  writeStdout(`${message}\n`);
}

function toPublicAgentBrowserToolStatus(
  status: ManagedWebBackendStatus,
): PublicAgentBrowserToolStatus {
  const { socketDir: _socketDir, ...publicStatus } = status;
  return publicStatus;
}

function toPublicWebResult(data: Record<string, unknown>): Record<string, unknown> {
  const status = data.status;
  if (!isAgentBrowserToolStatus(status)) return data;
  return {
    ...data,
    status: toPublicAgentBrowserToolStatus(status),
  };
}

function isAgentBrowserToolStatus(value: unknown): value is ManagedWebBackendStatus {
  return (
    typeof value === 'object' &&
    value !== null &&
    'socketDir' in value &&
    'installDir' in value &&
    'binaryPath' in value
  );
}
