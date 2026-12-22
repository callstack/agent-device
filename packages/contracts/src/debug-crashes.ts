import type { DeviceCommandBaseOptions } from './client-connection.ts';

export type DebugCrashCategory = 'crash' | 'jetsam' | 'cpu';

export type DebugCrashesOptions = DeviceCommandBaseOptions & {
  action?: 'crashes';
  match?: string;
  limit?: number;
  out?: string;
};

export type DebugCrashArtifact = {
  name: string;
  relativePath: string;
  modifiedAt?: string;
  sizeBytes?: number;
  category: DebugCrashCategory;
  localPath?: string;
};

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
}>;

export type DebugCrashesRuntimeOperations = {
  pullDebugCrashes(input: PullDebugCrashesRuntimeInput): Promise<DebugCrashesResult>;
};
