import fs from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { mkdtempForTestSync } from '../tmp-dir.fixtures.ts';
import { persistRecordingTelemetry } from './telemetry.ts';

test('writes startedAt in ISO-8601 UTC format alongside generatedAt and sorted events', () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const startedAt = Date.parse('2026-12-29T12:00:00.250Z');
    vi.setSystemTime(Date.parse('2026-12-29T12:00:05.500Z'));
    const dir = mkdtempForTestSync('agent-device-recording-telemetry-');
    const outPath = path.join(dir, 'clip.mp4');
    const recording = {
      outPath,
      startedAt,
      gestureEvents: [
        { kind: 'tap' as const, tMs: 1_200, x: 50, y: 60 },
        { kind: 'tap' as const, tMs: 300, x: 10, y: 20 },
      ],
      telemetryPath: undefined as string | undefined,
    };

    const telemetryPath = persistRecordingTelemetry({ recording });

    expect(telemetryPath).toBe(path.join(dir, 'clip.gesture-telemetry.json'));
    expect(recording.telemetryPath).toBe(telemetryPath);
    expect(JSON.parse(fs.readFileSync(telemetryPath, 'utf8'))).toEqual({
      version: 1,
      startedAt: '2026-12-29T12:00:00.250Z',
      generatedAt: '2026-12-29T12:00:05.500Z',
      events: [
        { kind: 'tap', tMs: 300, x: 10, y: 20 },
        { kind: 'tap', tMs: 1_200, x: 50, y: 60 },
      ],
    });
  } finally {
    vi.useRealTimers();
  }
});

test('omits startedAt when the caller does not provide one', () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(Date.parse('2026-12-29T12:00:05.500Z'));
    const dir = mkdtempForTestSync('agent-device-recording-telemetry-');
    const outPath = path.join(dir, 'clip.mp4');
    const telemetryPath = persistRecordingTelemetry({
      recording: {
        outPath,
        gestureEvents: [],
      },
    });

    const parsed = JSON.parse(fs.readFileSync(telemetryPath, 'utf8'));
    expect(parsed).toEqual({
      version: 1,
      generatedAt: '2026-12-29T12:00:05.500Z',
      events: [],
    });
    expect('startedAt' in parsed).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});
