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

/** A state of the device itself, so it also fails every later copy and ends the pull. */
export type DebugCrashDeviceFailure =
  | 'device-connecting'
  | 'device-locked'
  | 'device-not-paired'
  | 'device-service-timed-out'
  | 'device-unreachable'
  | 'developer-disk-image-unavailable'
  | 'developer-mode-off';

export type DebugCrashOutcome =
  | { outcome: 'listed' }
  | { outcome: 'pulled'; localPath: string }
  | {
      outcome: 'failed';
      /** `not-delivered`: the daemon copied the report, but the client could not save it. */
      reason: DebugCrashDeviceFailure | 'copy-failed' | 'copy-timed-out' | 'not-delivered';
    }
  | { outcome: 'not-attempted'; reason: DebugCrashDeviceFailure | 'deadline' };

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
