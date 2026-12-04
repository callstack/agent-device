import fs from 'node:fs';
import path from 'node:path';
import type { RecordingGestureEvent } from '@agent-device/contracts/screen-recording-runtime';
import { SCROLL_DIRECTIONS } from '@agent-device/contracts/scroll-gesture';

type RecordingTelemetryEnvelope = {
  version: 1;
  generatedAt: string;
  events: RecordingGestureEvent[];
};

type RecordingTelemetryState = {
  outPath: string;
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
  events: RecordingGestureEvent[];
}): string {
  const telemetryPath = deriveRecordingTelemetryPath(params.videoPath);
  const payload: RecordingTelemetryEnvelope = {
    version: 1,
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
    events: recording.gestureEvents,
  });
  recording.telemetryPath = telemetryPath;
  return telemetryPath;
}

const OPTIONAL_NUMBER_FIELDS = ['referenceWidth', 'referenceHeight', 'amount', 'pixels'] as const;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isGestureEvent(value: unknown): value is RecordingGestureEvent {
  if (typeof value !== 'object' || value === null) return false;
  const event = value as Record<string, unknown>;
  if (![event.tMs, event.x, event.y].every(isFiniteNumber)) return false;
  if (OPTIONAL_NUMBER_FIELDS.some((key) => event[key] !== undefined && !isFiniteNumber(event[key])))
    return false;
  const travels = [event.x2, event.y2, event.durationMs].every(isFiniteNumber);
  switch (event.kind) {
    case 'tap':
    case 'longpress':
      return event.durationMs === undefined || isFiniteNumber(event.durationMs);
    case 'swipe':
      return travels;
    case 'scroll':
      return travels && SCROLL_DIRECTIONS.some((direction) => direction === event.contentDirection);
    case 'back-swipe':
      return travels && (event.edge === 'left' || event.edge === 'right');
    case 'pinch':
      return isFiniteNumber(event.scale) && isFiniteNumber(event.durationMs);
    default:
      return false;
  }
}

/** The events of a telemetry file `record stop` wrote, or undefined when it is not that envelope. */
export function parseRecordingTelemetry(raw: string): RecordingGestureEvent[] | undefined {
  let envelope: unknown;
  try {
    envelope = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof envelope !== 'object' || envelope === null) return undefined;
  const { version, events } = envelope as { version?: unknown; events?: unknown };
  if (version !== 1 || !Array.isArray(events) || !events.every(isGestureEvent)) return undefined;
  return events;
}
