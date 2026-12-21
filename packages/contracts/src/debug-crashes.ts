export type DebugCrashesSource = 'device' | 'simulator';

export type DebugCrashCategory = 'crash' | 'jetsam' | 'cpu';

export type DebugCrashesOptions = {
  action?: 'crashes';
  source?: DebugCrashesSource;
  udid?: string;
  device?: string;
  platform?: string;
  match?: string;
  includeJetsam?: boolean;
  since?: string;
  limit?: number;
  out?: string;
  cwd?: string;
};

export type DebugCrashArtifact = {
  name: string;
  relativePath: string;
  source: DebugCrashesSource;
  modifiedAt?: string;
  sizeBytes?: number;
  category: DebugCrashCategory;
  localPath?: string;
};

export type DebugCrashesResult = {
  kind: 'debugCrashes';
  platform: 'apple';
  source: DebugCrashesSource;
  deviceId?: string;
  outDir?: string;
  matchedCount: number;
  pulledCount: number;
  artifacts: DebugCrashArtifact[];
  warnings?: string[];
  message: string;
};
