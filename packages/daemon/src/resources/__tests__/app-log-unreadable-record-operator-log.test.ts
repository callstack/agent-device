/**
 * An unreadable app-log record refuses every later `logs start`, and the refusal alone cannot say
 * which record it was. The blocking record's host path goes to `daemon.log`, the operator sink
 * startup recovery already writes to. The answer, its hint, and the fetchable request record stay
 * generic, because a remote caller reads those (#1801) and must not learn daemon-host paths.
 */
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { appLogResourceStore } from '@agent-device/capture-kit/app-log-durable-resource';
import { resourceAdmissionWorld } from '../../core/composite-resource-admission.fixtures.ts';

const BLOCKING_SESSION = 'legacy-run-7';
const START_PREFLIGHT_PHASE = 'app_log_start_preflight_record_unreattachable';

test('an unreadable record is named to daemon.log only, and the refusal stays generic', async () => {
  const world = await resourceAdmissionWorld();
  try {
    const blockingPath = writeUnreadableRecord(
      world.sessionStore.resolveSessionDir(BLOCKING_SESSION),
    );

    const error = (await world.call('logs', ['start'])).json.error?.data;

    // The caller-facing answer refuses exactly as before: same kind, same generic prose, and it
    // names no location anywhere on it.
    expect(error?.message).toContain('unreattachable');
    expect(error?.retriable).toBe(false);
    expect(error?.details?.reason).toBe('descriptor-invalid');
    expect(JSON.stringify(error)).not.toContain(blockingPath);
    expect(JSON.stringify(error)).not.toContain(path.dirname(blockingPath));

    // The request record a remote caller fetches by its locator carries no trace of the path
    // either, and no start-preflight event of its own.
    const requestRecord = fs.readFileSync(String(error?.logPath), 'utf8');
    expect(requestRecord).not.toContain(START_PREFLIGHT_PHASE);
    expect(requestRecord).not.toContain(blockingPath);

    // The host operator gets the name of the record to inspect, in the daemon's own log.
    const daemonEvents = readNdjson(path.join(world.daemon.stateDir, 'daemon.log'));
    expect(daemonEvents).toContainEqual(
      expect.objectContaining({
        level: 'warn',
        phase: START_PREFLIGHT_PHASE,
        data: { resourcePath: blockingPath },
      }),
    );

    // The refusal retains the blocking record untouched as the manual-recovery evidence its hint
    // points at, and removing that record is what unblocks the start.
    expect(fs.readFileSync(blockingPath, 'utf8')).toBe('{');
  } finally {
    await world.daemon.close();
  }
});

function writeUnreadableRecord(sessionDir: string): string {
  const resourcePath = appLogResourceStore.resolvePath(sessionDir);
  fs.mkdirSync(path.dirname(resourcePath), { recursive: true });
  fs.writeFileSync(resourcePath, '{');
  return resourcePath;
}

function readNdjson(filePath: string): Record<string, unknown>[] {
  return fs
    .readFileSync(filePath, 'utf8')
    .trim()
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}
