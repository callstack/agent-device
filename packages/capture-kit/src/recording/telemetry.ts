import fs from 'node:fs';
import path from 'node:path';
import type {
  RecordingGestureEvent,
  RecordingMarker,
} from '@agent-device/contracts/screen-recording-runtime';

type RecordingTelemetryEnvelope = {
  version: 1;
  generatedAt: string;
  events: RecordingGestureEvent[];
  markers?: RecordingMarker[];
};

type RecordingTelemetryState = {
  outPath: string;
  gestureEvents: RecordingGestureEvent[];
  markers?: readonly RecordingMarker[];
  telemetryPath?: string;
};

export function deriveRecordingTelemetryPath(videoPath: string): string {
  const parsed = path.parse(videoPath);
  return path.join(parsed.dir, `${parsed.name}.gesture-telemetry.json`);
}

function normalizeByTimestamp<T extends { tMs: number }>(items: readonly T[]): T[] {
  return [...items].sort((left, right) => left.tMs - right.tMs);
}

function writeRecordingTelemetry(params: {
  videoPath: string;
  events: RecordingGestureEvent[];
  markers?: readonly RecordingMarker[];
}): string {
  const telemetryPath = deriveRecordingTelemetryPath(params.videoPath);
  const markers = params.markers?.length ? normalizeByTimestamp(params.markers) : undefined;
  const payload: RecordingTelemetryEnvelope = {
    version: 1,
    generatedAt: new Date().toISOString(),
    events: normalizeByTimestamp(params.events),
    ...(markers ? { markers } : {}),
  };
  fs.writeFileSync(telemetryPath, JSON.stringify(payload, null, 2));
  return telemetryPath;
}

export function persistRecordingTelemetry(params: { recording: RecordingTelemetryState }): string {
  const { recording } = params;
  const telemetryPath = writeRecordingTelemetry({
    videoPath: recording.outPath,
    events: recording.gestureEvents,
    markers: recording.markers,
  });
  recording.telemetryPath = telemetryPath;
  return telemetryPath;
}
