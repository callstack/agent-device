import fs from 'node:fs';
import path from 'node:path';
import type { RecordingGestureEvent } from '@agent-device/contracts/screen-recording-runtime';

type RecordingTelemetryEnvelope = {
  version: 1;
  startedAt?: string;
  generatedAt: string;
  events: RecordingGestureEvent[];
};

type RecordingTelemetryState = {
  outPath: string;
  startedAt?: number;
  gestureEvents: RecordingGestureEvent[];
  telemetryPath?: string;
};

export function deriveRecordingTelemetryPath(videoPath: string): string {
  const parsed = path.parse(videoPath);
  return path.join(parsed.dir, `${parsed.name}.gesture-telemetry.json`);
}

function normalizeRecordingTelemetryEvents(
  events: RecordingGestureEvent[],
): RecordingGestureEvent[] {
  return [...events].sort((left, right) => left.tMs - right.tMs);
}

function writeRecordingTelemetry(params: {
  videoPath: string;
  startedAt?: number;
  events: RecordingGestureEvent[];
}): string {
  const telemetryPath = deriveRecordingTelemetryPath(params.videoPath);
  const payload: RecordingTelemetryEnvelope = {
    version: 1,
    ...(typeof params.startedAt === 'number' && Number.isFinite(params.startedAt)
      ? { startedAt: new Date(params.startedAt).toISOString() }
      : {}),
    generatedAt: new Date().toISOString(),
    events: normalizeRecordingTelemetryEvents(params.events),
  };
  fs.writeFileSync(telemetryPath, JSON.stringify(payload, null, 2));
  return telemetryPath;
}

export function persistRecordingTelemetry(params: { recording: RecordingTelemetryState }): string {
  const { recording } = params;
  const telemetryPath = writeRecordingTelemetry({
    videoPath: recording.outPath,
    ...(recording.startedAt === undefined ? {} : { startedAt: recording.startedAt }),
    events: recording.gestureEvents,
  });
  recording.telemetryPath = telemetryPath;
  return telemetryPath;
}
