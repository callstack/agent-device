export { createSdkClient as createAgentDeviceClient } from '@agent-device/client';
export { ensureDaemon } from './ensure-daemon.ts';
export { stopDaemon, type DaemonStopReport, type StopDaemonOptions } from './stop-daemon.ts';
export {
  AppError,
  isAgentDeviceError,
  normalizeAgentDeviceError,
} from '@agent-device/kernel/errors';
export type { AgentDeviceClient } from '../client/client-types.ts';
export type {
  CaptureScreenshotResult,
  CaptureSnapshotResult,
  DeviceBootOptions,
  LeaseAllocateOptions,
  LeaseScopedOptions,
  LogsClearResult,
  LogsMarkResult,
  LogsOptions,
  LogsReadResult,
  LogsStartResult,
  PressOptions,
} from '@agent-device/contracts/client';
export type {
  AppLogEntry,
  AppLogEntryLevel,
  AppLogState,
  LogAction,
  LogBackend,
} from '@agent-device/contracts/observability';
export { formatPinnedRef, type SnapshotNode } from '@agent-device/kernel/snapshot';
