import path from 'node:path';
import type { EnvMap } from '@agent-device/kernel/source-value';
import { uniqueStrings } from '@agent-device/kernel/collections';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import { hostFileStatSync, readHostDirectorySync } from '@agent-device/host-kit/host-file';
import {
  type OwnedProcessRecordStore,
  reapOwnedProcessRecordsAtStartup,
} from '@agent-device/host-kit/process';

import { agentBrowserFleetOf } from './agent-browser-fleet.ts';
import type { AgentBrowserToolStatus } from './agent-browser-tool.ts';
import {
  MANAGED_WEB_BROWSER_PROCESS_PURPOSE,
  CONFINED_WEB_BROWSER_PROCESS_PURPOSE,
  managedWebBrowserProcessRecordIsDead,
} from './agent-browser-process-record.ts';
import type { AgentBrowserProcessSummary } from './agent-browser-process-record.ts';
export {
  agentBrowserChromeLaunchMarker,
  appendAgentDeviceChromeArgs,
  inspectManagedAgentBrowserProcesses,
  summarizeAgentBrowserProcesses,
} from './agent-browser-process-record.ts';
export type { AgentBrowserProcessSummary } from './agent-browser-process-record.ts';

const WEB_BROWSER_REAP_TERM_TIMEOUT_MS = 1_500;
const WEB_BROWSER_REAP_KILL_TIMEOUT_MS = 1_000;
const PROVIDER_STARTUP_CLEANUP_DEBOUNCE_MS = 30_000;
export const DEFAULT_AGENT_BROWSER_IDLE_TIMEOUT_MS = 5 * 60_000;

export type AgentBrowserCleanupSkipReason = 'open-web-session' | 'recent-browser-activity';

export type AgentBrowserCleanupResult = AgentBrowserProcessSummary & {
  signalPids: number[];
  skipped?: {
    reason: AgentBrowserCleanupSkipReason;
    openWebSessionNames?: string[];
    idleTimeoutMs?: number;
    latestActivityMs?: number;
  };
};

export type AgentBrowserCleanupOptions = {
  /** The caller's host: its environment carries the idle-timeout overrides. */
  env: Readonly<EnvMap>;
  openWebSessionNames?: readonly string[];
  ownedProcessRecords?: OwnedProcessRecordStore;
  /** Only the caller's pending open is excluded when checking this session for browser ownership. */
  startingSession?: string;
};

const providerStartupCleanupAttempts = new Map<string, number>();

export function resolveAgentBrowserIdleTimeoutMs(env: NodeJS.ProcessEnv): number {
  return (
    readPositiveInteger(env.AGENT_BROWSER_IDLE_TIMEOUT_MS) ??
    readPositiveInteger(env.AGENT_DEVICE_WEB_IDLE_TIMEOUT_MS) ??
    DEFAULT_AGENT_BROWSER_IDLE_TIMEOUT_MS
  );
}

export async function cleanupManagedAgentBrowserOrphans(
  status: AgentBrowserToolStatus,
  reason: 'daemon-startup' | 'provider-startup',
  options: AgentBrowserCleanupOptions,
): Promise<AgentBrowserCleanupResult> {
  const store = options.ownedProcessRecords;
  if (reason === 'daemon-startup' && store) {
    const confinedPurposes = uniqueStrings(
      store
        .read()
        .filter((entry) => entry.scope.kind === 'daemon' && entry.status === 'decoded')
        .flatMap((entry) => entry.records)
        .map((record) => record.purpose)
        .filter((purpose) => purpose.startsWith(`${CONFINED_WEB_BROWSER_PROCESS_PURPOSE}:`)),
    );
    if (confinedPurposes.length > 0) {
      await reapOwnedProcessRecordsAtStartup(store, {
        purposes: confinedPurposes,
        termTimeoutMs: WEB_BROWSER_REAP_TERM_TIMEOUT_MS,
        killTimeoutMs: WEB_BROWSER_REAP_KILL_TIMEOUT_MS,
      });
    }
  }
  const openWebSessionNames = uniqueStrings(
    (options.openWebSessionNames ?? []).filter((value) => value.length > 0),
  );
  if (openWebSessionNames.length > 0) {
    return skippedCleanupResult('open-web-session', { openWebSessionNames });
  }

  const idleTimeoutMs = resolveAgentBrowserIdleTimeoutMs(options.env);
  const latestActivityMs = readLatestManagedBrowserActivityMs(status);
  if (latestActivityMs !== undefined && Date.now() - latestActivityMs < idleTimeoutMs) {
    return skippedCleanupResult('recent-browser-activity', { idleTimeoutMs, latestActivityMs });
  }
  if (!store) return emptyCleanupResult();
  const fleet = agentBrowserFleetOf(store);
  return await fleet.updateRecord(async () => {
    if (fleet.sessions().length > 0 && (await managedWebBrowserProcessRecordIsDead(store))) {
      fleet.evictLaunched();
    }
    const fleetSessions = fleet.sessions(options.startingSession);
    if (fleetSessions.length > 0) {
      return skippedCleanupResult('open-web-session', { openWebSessionNames: [...fleetSessions] });
    }
    const reaped = await reapOwnedProcessRecordsAtStartup(store, {
      openWebSessionNames,
      purposes: [MANAGED_WEB_BROWSER_PROCESS_PURPOSE],
      termTimeoutMs: WEB_BROWSER_REAP_TERM_TIMEOUT_MS,
      killTimeoutMs: WEB_BROWSER_REAP_KILL_TIMEOUT_MS,
    });
    const signalPids = [...reaped.terminatedPids];
    if (reaped.inspected > 0) {
      emitDiagnostic({
        level: 'warn',
        phase: 'web_agent_browser_orphan_cleanup',
        data: {
          reason,
          count: reaped.inspected,
          pids: [...reaped.inspectedPids],
          signalPids,
          unconfirmedPids: [...reaped.unconfirmedPids],
          survivedPids: [...reaped.survivedPids],
          stateDir: status.stateDir,
          installDir: status.installDir,
        },
      });
    }
    return {
      count: reaped.inspected,
      pids: [...reaped.inspectedPids],
      processes: [],
      signalPids,
    };
  });
}

export async function cleanupManagedAgentBrowserOrphansForProviderStartup(
  status: AgentBrowserToolStatus,
  options: AgentBrowserCleanupOptions,
): Promise<AgentBrowserCleanupResult | undefined> {
  const now = Date.now();
  const key = path.resolve(status.stateDir);
  const lastAttemptMs = providerStartupCleanupAttempts.get(key);
  if (lastAttemptMs !== undefined && now - lastAttemptMs < PROVIDER_STARTUP_CLEANUP_DEBOUNCE_MS) {
    return undefined;
  }
  providerStartupCleanupAttempts.set(key, now);
  return await cleanupManagedAgentBrowserOrphans(status, 'provider-startup', options);
}

function readPositiveInteger(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function skippedCleanupResult(
  reason: AgentBrowserCleanupSkipReason,
  details: Omit<NonNullable<AgentBrowserCleanupResult['skipped']>, 'reason'>,
): AgentBrowserCleanupResult {
  return {
    count: 0,
    pids: [],
    processes: [],
    signalPids: [],
    skipped: { reason, ...details },
  };
}

function emptyCleanupResult(): AgentBrowserCleanupResult {
  return { count: 0, pids: [], processes: [], signalPids: [] };
}

function readLatestManagedBrowserActivityMs(status: AgentBrowserToolStatus): number | undefined {
  const mtimes = readDirectoryEntries(status.socketDir)
    .map((entryPath) => readPathMtimeMs(entryPath))
    .filter((mtimeMs): mtimeMs is number => mtimeMs !== undefined);
  return mtimes.length > 0 ? Math.max(...mtimes) : undefined;
}

function readDirectoryEntries(dirPath: string): string[] {
  try {
    return readHostDirectorySync(dirPath).map((entry) => path.join(dirPath, entry));
  } catch {
    return [];
  }
}

function readPathMtimeMs(filePath: string): number | undefined {
  try {
    return hostFileStatSync(filePath).mtimeMs;
  } catch {
    return undefined;
  }
}
