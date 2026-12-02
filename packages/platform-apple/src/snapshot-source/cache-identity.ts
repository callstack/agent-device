import { SHARED_SNAPSHOT_BRIDGE_READER_FILENAMES } from '@agent-device/apple-runner';

/** The guest bridge: its socket server plus the reader it shares with the runner. */
export const SNAPSHOT_BRIDGE_SOURCE_FILENAMES = [
  'SnapshotBridge.m',
  ...SHARED_SNAPSHOT_BRIDGE_READER_FILENAMES,
] as const;
// Translation units only: an included header belongs in the fingerprint, not argv.
export const SNAPSHOT_BRIDGE_COMPILE_FILENAMES = SNAPSHOT_BRIDGE_SOURCE_FILENAMES.filter(
  (filename) => filename.endsWith('.m'),
);
