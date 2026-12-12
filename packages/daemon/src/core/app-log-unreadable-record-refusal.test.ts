/**
 * The unreadable-record refusal a caller gets from the daemon: it names the record that blocks the
 * start, so the caller can find it. The refusal, its reason, and the record on disk are otherwise
 * what they were — nothing here clears the blocking record — and the answer names no location.
 */
import path from 'node:path';
import fs from 'node:fs';
import { expect, test } from 'vitest';
import { appLogResourceStore } from '@agent-device/capture-kit/app-log-durable-resource';
import { resourceAdmissionWorld } from './composite-resource-admission.fixtures.ts';

const BLOCKING_SESSION = 'legacy-run-7';
const BLOCKING_FILE = 'app-log.resource.json';
const START_PREFLIGHT_PHASE = 'app_log_start_preflight_record_unreattachable';

test('logs start names the unreadable record that blocks it', async () => {
  const world = await resourceAdmissionWorld();
  try {
    const blockingPath = writeUnreadableRecord(world.sessionStore.resolveSessionDir(BLOCKING_SESSION));

    const error = (await world.call('logs', ['start'])).json.error?.data;

    expect(error?.message).toContain('unreattachable');
    expect(error?.retriable).toBe(false);
    expect(error?.details).toMatchObject({
      reason: 'descriptor-invalid',
      sessionDirectory: BLOCKING_SESSION,
      fileName: BLOCKING_FILE,
    });
    expect(error?.hint).toContain(`"${BLOCKING_SESSION}"`);
    expect(error?.hint).toContain(BLOCKING_FILE);
    // Those two names are the whole addition, and neither is a location: the refusal points at the
    // record without printing where it sits on this host.
    expect(JSON.stringify(error?.details)).not.toContain(blockingPath);
    expect(JSON.stringify(error?.hint)).not.toContain(blockingPath);
    expect(fs.readFileSync(blockingPath, 'utf8')).toBe('{');
  } finally {
    await world.daemon.close();
  }
});

test('a second start repeats the same names, and the refusal goes when the record does', async () => {
  const world = await resourceAdmissionWorld();
  try {
    const blockingPath = writeUnreadableRecord(world.sessionStore.resolveSessionDir(BLOCKING_SESSION));

    // The record blocks every later start of this kind, so a caller who arrives second is not left
    // guessing: the same names come back each time.
    for (const attempt of [1, 2]) {
      const error = (await world.call('logs', ['start'])).json.error?.data;
      expect(error?.details, `attempt ${attempt}`).toMatchObject({
        reason: 'descriptor-invalid',
        sessionDirectory: BLOCKING_SESSION,
        fileName: BLOCKING_FILE,
      });
    }

    // The refusal is the record's, not the daemon's state: removing it by hand, the repair this
    // diagnostic exists to make findable, unblocks the start.
    fs.rmSync(blockingPath);
    const started = await world.call('logs', ['start']);
    expect(started.json.error, JSON.stringify(started.json)).toBeUndefined();
  } finally {
    await world.daemon.close();
  }
});

/**
 * The request record this refusal writes — the record `diagnosticsRecord` locates — names the
 * blocking record and never where it sits, so a remote caller that fetches it learns the same two
 * names and no daemon-host path.
 */
test('the refusal writes the blocking record names to its request record without a path', async () => {
  const world = await resourceAdmissionWorld();
  try {
    const blockingPath = writeUnreadableRecord(world.sessionStore.resolveSessionDir(BLOCKING_SESSION));

    const error = (await world.call('logs', ['start'])).json.error?.data;

    const events = fs
      .readFileSync(String(error?.logPath), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { level: string; phase: string; data?: unknown });
    const diagnostic = events.find((event) => event.phase === START_PREFLIGHT_PHASE);
    expect(diagnostic).toEqual(
      expect.objectContaining({
        level: 'warn',
        phase: START_PREFLIGHT_PHASE,
        session: 'resource-session',
        requestId: expect.any(String),
        data: {
          sessionDirectory: BLOCKING_SESSION,
          fileName: BLOCKING_FILE,
          reason: 'descriptor-invalid',
        },
      }),
    );
    expect(JSON.stringify(diagnostic)).not.toContain(blockingPath);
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
