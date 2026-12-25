import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { mkdtempForTestSync } from '../tmp-dir.fixtures.ts';
import { deriveRecordingTelemetryPath, persistRecordingTelemetry } from './telemetry.ts';

test('persistRecordingTelemetry writes sorted markers alongside events', () => {
  const dir = mkdtempForTestSync('agent-device-telemetry-markers-');
  const videoPath = path.join(dir, 'demo.mp4');

  const telemetryPath = persistRecordingTelemetry({
    recording: {
      outPath: videoPath,
      gestureEvents: [{ kind: 'tap', tMs: 300, x: 10, y: 20 }],
      markers: [
        { tMs: 900, label: 'done' },
        { tMs: 120, label: 'login' },
      ],
    },
  });

  expect(telemetryPath).toBe(deriveRecordingTelemetryPath(videoPath));
  const payload = JSON.parse(fs.readFileSync(telemetryPath, 'utf8'));
  expect(payload.events).toEqual([{ kind: 'tap', tMs: 300, x: 10, y: 20 }]);
  expect(payload.markers).toEqual([
    { tMs: 120, label: 'login' },
    { tMs: 900, label: 'done' },
  ]);
});

test('persistRecordingTelemetry omits markers when none were recorded', () => {
  const dir = mkdtempForTestSync('agent-device-telemetry-empty-markers-');
  const telemetryPath = persistRecordingTelemetry({
    recording: { outPath: path.join(dir, 'demo.mp4'), gestureEvents: [], markers: [] },
  });

  const payload = JSON.parse(fs.readFileSync(telemetryPath, 'utf8'));
  expect('markers' in payload).toBe(false);
});
