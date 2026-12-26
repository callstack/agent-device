// The public API vocabulary for perf, logs, events, network, audio and recording capture.

import type { AppLogEntry, AppLogState, LogAction, LogBackend } from './logs.ts';
import type { PerfAction, PerfArea, PerfKind, PerfSubject } from './perf.ts';
import type { RecordingExportQuality } from './recording-export-quality.ts';
import type { RecordingScope } from './recording-scope.ts';
import type { NetworkIncludeMode } from '@agent-device/kernel/contracts';
import type { AgentDeviceRequestOverrides, DeviceCommandBaseOptions } from './client-connection.ts';

export type PerfOptions = DeviceCommandBaseOptions & {
  /** Select focused performance evidence. */
  area: PerfArea;
  subject?: PerfSubject;
  action?: PerfAction;
  kind?: PerfKind;
  template?: string;
  out?: string;
  tracePath?: string;
};

export type LogsOptions = AgentDeviceRequestOverrides & {
  action?: LogAction;
  message?: string;
  restart?: boolean;
  /** `read`: the most entries to return. */
  limit?: number;
  /** `read`: a cursor an earlier logs command returned. Omit it to read from the oldest line. */
  cursor?: string;
};

export type LogsReadOptions = AgentDeviceRequestOverrides & {
  action: 'read';
  /** The most entries to return. */
  limit?: number;
  /** A cursor an earlier logs command returned. Omit it to read from the oldest line. */
  cursor?: string;
};

export type LogsStartOptions = AgentDeviceRequestOverrides & {
  action: 'start';
};

export type LogsClearOptions = AgentDeviceRequestOverrides & {
  action: 'clear';
  restart?: boolean;
};

export type LogsMarkOptions = AgentDeviceRequestOverrides & {
  action: 'mark';
  message?: string;
};

export type LogsReadResult = Readonly<{
  path: string;
  active: boolean;
  state: AppLogState;
  backend: LogBackend;
  cursor: string;
  limit: number;
  entries: readonly AppLogEntry[];
  /** Present only when more complete lines follow this page. */
  nextCursor?: string;
  /** The position after the last line this page covered; a tailing reader resumes from it. */
  endCursor: string;
}>;

export type LogsStartResult = Readonly<{
  path: string;
  started: true;
  relaunched?: true;
  cursor?: string;
}>;

export type LogsClearResult = Readonly<{
  path: string;
  cleared: boolean;
  removedRotatedFiles: number;
  restarted?: true;
  cursor?: string;
}>;

export type LogsMarkResult = Readonly<{
  path: string;
  marked: true;
  cursor?: string;
}>;

export type EventsOptions = AgentDeviceRequestOverrides & {
  cursor?: string;
  limit?: number;
};

export type NetworkOptions = DeviceCommandBaseOptions & {
  action?: 'dump' | 'log';
  limit?: number;
  include?: NetworkIncludeMode;
};

export type AudioOptions = DeviceCommandBaseOptions & {
  action?: 'probe';
  probeAction?: 'start' | 'status' | 'stop';
  durationMs?: number;
  bucketMs?: number;
};

export type RecordOptions = AgentDeviceRequestOverrides & {
  action: 'start' | 'stop' | 'mark';
  path?: string;
  label?: string;
  fps?: number;
  quality?: RecordingExportQuality;
  hideTouches?: boolean;
  recordingScope?: RecordingScope;
};

export type TraceOptions = AgentDeviceRequestOverrides & {
  action: 'start' | 'stop';
  path?: string;
};
