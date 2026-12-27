import type { DeviceCommandBaseOptions } from './client-connection.ts';

export type DebugCrashCategory = 'crash' | 'jetsam' | 'cpu';

export type DebugCrashesOptions = DeviceCommandBaseOptions & {
  action?: 'crashes';
  match?: string;
  limit?: number;
  out?: string;
};

export type DebugCrashFile = {
  name: string;
  relativePath: string;
  modifiedAt?: string;
  sizeBytes?: number;
  category: DebugCrashCategory;
};

export type DebugCrashOutcome =
  | { outcome: 'listed' }
  | { outcome: 'pulled'; localPath: string }
  | {
      outcome: 'failed';
      /** `not-delivered`: the report left the device, but the caller did not get it. */
      reason: 'copy-failed' | 'copy-timed-out' | 'not-delivered';
    }
  | { outcome: 'not-attempted'; reason: 'deadline' };

export type DebugCrashArtifact = DebugCrashFile & DebugCrashOutcome;

export type DebugCrashesResult = {
  kind: 'debugCrashes';
  platform: 'apple';
  deviceId: string;
  outDir?: string;
  matchedCount: number;
  pulledCount: number;
  reports: DebugCrashArtifact[];
  warnings?: string[];
  message: string;
};

export type PullDebugCrashesRuntimeInput = Readonly<{
  match?: string;
  limit?: number;
  outDir?: string;
  /** Epoch milliseconds by which the pull must have its result. */
  deadlineAtMs?: number;
}>;

export type DebugCrashesRuntimeOperations = {
  pullDebugCrashes(input: PullDebugCrashesRuntimeInput): Promise<DebugCrashesResult>;
};
