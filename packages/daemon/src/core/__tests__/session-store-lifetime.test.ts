import { clearRequestCanceled, markRequestCanceled } from '@agent-device/host-kit/request';
import { SessionCoordinator } from '../session-store.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import { DAEMON_LIFECYCLE_REASONS } from '@agent-device/daemon-contracts/daemon-resolution';
import {
  makeSession,
  makeRepairCompleteSession,
  makeRepairArmedSession,
  authoringPublication,
} from '../../__tests__/support/session-factories.ts';
import { makeSessionStore, storeSessionForTest } from '../../__tests__/support/store-factory.ts';
import { resolveRepairTombstonePath } from '@agent-device/daemon-contracts/session-repair-tombstone';

const ADDRESS = 'cwd:worktree:default';

function ended(error: unknown): boolean {
  return error instanceof AppError && error.details?.reason === 'session_lifetime_ended';
}

test('refs capture records while resolving rebuilds from the same lifetime', () => {
  const store = makeSessionStore();
  const session = makeSession('default');
  const initial = store.publish(ADDRESS, session);
  const lookup = store.lookup(ADDRESS)!;
  const listed = store.listRefs()[0]!;
  const byDevice = store.findByDevice(session.device.id)!;
  for (const ref of [lookup, listed, byDevice]) {
    assert.notEqual(ref, initial);
    assert.equal(ref.lifetime, initial.lifetime);
    assert.equal(ref.session, session);
    assert.equal(Object.isFrozen(ref), true);
  }
  const rebuilt = store.update(initial, { appName: 'Reopened' });
  assert.equal(initial.session, session);
  assert.equal(initial.session.appName, undefined);
  for (const ref of [initial, lookup, listed, byDevice]) {
    assert.equal(store.resolveCurrent(ref), rebuilt);
  }
  assert.equal(store.lookup(ADDRESS)?.session, rebuilt);
  const refreshed = store.refresh(initial);
  assert.equal(refreshed.lifetime, initial.lifetime);
  assert.equal(refreshed.session, rebuilt);
  assert.equal(initial.session, session);
  assert.equal(store.get('default'), undefined);
});

test('updates derive from the latest matching record and preserve intervening fields', () => {
  const store = makeSessionStore();
  const ref = store.publish(ADDRESS, makeSession('default', { createdAt: 10 }));
  store.update(ref, { appBundleId: 'com.example.updated' });
  store.update(ref, (current) => ({
    appName: current.appBundleId,
    createdAt: current.createdAt + 1,
  }));
  assert.equal(store.get(ADDRESS)?.appBundleId, 'com.example.updated');
  assert.equal(store.get(ADDRESS)?.appName, 'com.example.updated');
  assert.equal(store.get(ADDRESS)?.createdAt, 11);
  assert.equal(store.get(ADDRESS)?.actions, ref.session.actions);
});

test('address reuse with the same record still starts a different lifetime', () => {
  const store = makeSessionStore();
  const session = makeSession('default');
  const old = store.publish(ADDRESS, session);
  assert.equal(store.retire(old), true);
  const successor = store.publish(ADDRESS, session);
  store.setRuntimeHints(ADDRESS, { metroPort: 8082 });
  assert.notEqual(successor.lifetime, old.lifetime);
  assert.equal(store.resolveCurrent(old), undefined);
  assert.equal(store.refresh(old), old);
  assert.throws(() => store.requireCurrent(old), ended);
  assert.throws(() => store.update(old, { appName: 'Stale' }), ended);
  assert.equal(store.retire(old), false);
  assert.equal(store.get(ADDRESS), session);
  assert.equal(store.getRuntimeHints(ADDRESS)?.hints?.metroPort, 8082);
  assert.equal(store.retire(successor), true);
  assert.equal(store.getRuntimeHints(ADDRESS), undefined);
});

test('retirement removes empty session directories and preserves artifacts', () => {
  const store = makeSessionStore();
  const empty = store.publish(ADDRESS, makeSession('default'));
  const directory = store.ensureSessionDir(ADDRESS);
  assert.equal(store.retire(empty), true);
  assert.equal(fs.existsSync(directory), false);
  assert.equal(fs.existsSync(path.dirname(directory)), false);

  const successor = store.publish(ADDRESS, makeSession('default'));
  store.ensureSessionDir(ADDRESS);
  assert.equal(store.retire(empty), false);
  assert.equal(fs.existsSync(directory), true);
  const logPath = store.resolveAppLogPath(successor);
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.writeFileSync(logPath, 'retained log');
  assert.equal(store.retire(successor), true);
  assert.equal(fs.readFileSync(logPath, 'utf8'), 'retained log');
});

test('app-log paths are isolated per session lifetime and across colliding sanitized addresses', () => {
  const store = makeSessionStore();
  const collision = 'cwd_worktree_default';
  const first = store.publish(ADDRESS, makeSession('default'));
  const firstLog = store.resolveAppLogPath(first);
  const colliding = store.publish(collision, makeSession('default'));
  const collidingLog = store.resolveAppLogPath(colliding);
  assert.equal(store.resolveSessionDir(ADDRESS), store.resolveSessionDir(collision));
  assert.notEqual(firstLog, collidingLog);
  assert.equal(store.resolveAppLogPath(store.lookup(ADDRESS)!), firstLog);
  assert.equal(store.resolveAppLogPath(store.lookup(collision)!), collidingLog);

  assert.equal(store.retire(first), true);
  const reopened = store.publish(ADDRESS, makeSession('default'));
  assert.notEqual(store.resolveAppLogPath(reopened), firstLog);
  assert.equal(store.resolveAppLogPath(store.lookup(ADDRESS)!), store.resolveAppLogPath(reopened));
});

test.each(['callback exit', 'cancellation'])('session authority revokes on %s', (reason) => {
  const store = makeSessionStore();
  const sessions = new SessionCoordinator(store);
  const draft = makeSession('default');
  const requestId = `session-authority-${reason}`;
  let active = true;
  const req = {
    token: 't',
    session: ADDRESS,
    command: 'open',
    positionals: [],
    meta: { requestId },
    internal: { sessionAuthorityActive: () => active },
  };
  const authority = sessions.reserve(req, ADDRESS).publish(draft);
  const pending = sessions.reserve(req, 'next');
  assert.equal(authority.current()?.session.name, 'default');

  try {
    if (reason === 'callback exit') active = false;
    else markRequestCanceled(requestId);

    assert.equal(authority.current(), undefined);
    assert.throws(() => authority.writeScriptVersion());
    assert.throws(() => pending.publish(draft));
    assert.equal(store.lookup('next'), undefined);
  } finally {
    clearRequestCanceled(requestId);
  }
});

test('retained execution-host ownership follows the current session lifetime', () => {
  const store = makeSessionStore();
  const session = makeSession('default', {
    lease: { backend: 'ios-simulator', leaseId: 'lease-1', tenantId: 'tenant-a', runId: 'run-1' },
  });
  const old = store.publish(ADDRESS, session);
  store.retire(old, { retainExecutionHost: true });
  const [retained] = store.listRetainedExecutionHosts('lease-1');
  assert.ok(retained);
  assert.equal(store.ownsRetainedExecutionHost(retained), true);
  const successor = store.publish(ADDRESS, session);
  assert.equal(store.ownsRetainedExecutionHost(retained), false);
  assert.equal(store.retire(old, { retainExecutionHost: true }), false);
  assert.deepEqual(store.listRetainedExecutionHosts('lease-1'), []);
  store.retire(successor, { retainExecutionHost: true });
  assert.equal(store.releaseRetainedExecutionHost(retained), false);
  assert.equal(store.listRetainedExecutionHosts('lease-1').length, 1);
});

test('retired updates cannot run their derivation or resurrect a record', () => {
  const store = makeSessionStore();
  const ref = store.publish(ADDRESS, makeSession('default'));
  store.retire(ref);
  let ran = false;
  assert.throws(
    () =>
      store.update(ref, () => {
        ran = true;
        return { appName: 'Late' };
      }),
    ended,
  );
  assert.equal(ran, false);
  assert.equal(store.lookup(ADDRESS), undefined);
});

test('an occupied address cannot be published again', () => {
  const store = makeSessionStore();
  const ref = store.publish(ADDRESS, makeSession('default'));
  assert.throws(
    () => store.publish(ADDRESS, makeSession('default')),
    (error) => error instanceof AppError && error.details?.reason === 'session_address_occupied',
  );
  assert.equal(store.requireCurrent(ref), ref.session);
});

test('shutdown closes draft admission while allowing the current lifetime to settle', () => {
  const store = makeSessionStore();
  const ref = store.publish(ADDRESS, makeSession('default'));
  store.closeAdmission();
  assert.throws(
    () => store.publish('late-draft', makeSession('late-draft')),
    (error) =>
      error instanceof AppError &&
      error.details?.reason === DAEMON_LIFECYCLE_REASONS.shuttingDown.reason,
  );
  store.update(ref, { appName: 'Settled' });
  assert.equal(store.requireCurrent(ref).appName, 'Settled');
  assert.equal(store.retire(ref), true);
  assert.equal(store.lookup('late-draft'), undefined);
});

test('a ref from another store has no authority over the same address', () => {
  const source = makeSessionStore();
  const target = makeSessionStore();
  const foreign = source.publish(ADDRESS, makeSession('default'));
  const local = target.publish(ADDRESS, foreign.session);
  assert.equal(target.resolveCurrent(foreign), undefined);
  assert.throws(() => target.update(foreign, { appName: 'Foreign' }), ended);
  assert.equal(target.retire(foreign), false);
  assert.equal(target.requireCurrent(local), foreign.session);
});

test('script writes use the latest matching record and refuse a retired lifetime', () => {
  const store = makeSessionStore();
  const ref = store.publish(ADDRESS, makeSession('default'));
  store.update(ref, {
    scriptPublication: authoringPublication('armed'),
    actions: [{ ts: 1, command: 'click', positionals: ['id="late-action"'], flags: {} }],
  });
  const result = store.writeSessionLog(ref);
  assert.equal(result.written, true);
  if (result.written) assert.match(fs.readFileSync(result.path, 'utf8'), /late-action/);
  store.retire(ref);
  const successor = store.publish(ADDRESS, makeRepairCompleteSession('default'));
  assert.throws(() => store.writeSessionLog(ref), ended);
  store.finalizeRepairTeardown(ref);
  const state = store.requireCurrent(successor).scriptPublication;
  assert.equal(state?.kind, 'repair');
  if (state?.kind === 'repair') assert.equal(state.status, 'complete');
  assert.equal(successor.session.actions.length, 0);
});

test('action recording uses the latest matching record and its scoped journal', async () => {
  const store = makeSessionStore();
  const ref = store.publish(ADDRESS, makeSession('default'));
  const publicSlot = store.publish('default', makeSession('default'));
  const current = store.update(ref, { actions: [] });
  store.recordAction(ref, {
    command: 'click',
    positionals: ['id="continue"'],
    flags: { saveScript: true },
  });
  await store.flushEvents();
  assert.deepEqual(
    current.actions.map((action) => action.command),
    ['click'],
  );
  assert.equal(ref.session.actions.length, 0);
  assert.equal(ref.session.scriptPublication, undefined);
  assert.equal(current.scriptPublication?.kind, 'authoring');
  assert.equal(publicSlot.session.actions.length, 0);
  assert.equal(fs.existsSync(store.resolveEventLogPath(publicSlot)), false);
  assert.equal(store.readEvents(ref).events[0]?.session, ADDRESS);
});

test.each([{}, { noRecord: true }])(
  'retired action recording refuses before flags or journal writes, flags=%j',
  async (flags) => {
    const store = makeSessionStore();
    const session = makeSession('default');
    const ref = store.publish(ADDRESS, session);
    store.retire(ref);
    const successor = store.publish(ADDRESS, session);
    assert.throws(
      () =>
        store.recordAction(ref, {
          command: 'click',
          positionals: ['id="continue"'],
          flags: { saveScript: true, ...flags },
        }),
      ended,
    );
    await store.flushEvents();
    assert.equal(store.requireCurrent(successor), session);
    assert.equal(session.actions.length, 0);
    assert.equal(session.scriptPublication, undefined);
    assert.equal(fs.existsSync(store.resolveEventLogPath(ref)), false);
    assert.equal(fs.existsSync(store.resolveEventLogPath(successor)), false);
  },
);

test('repair tombstones follow the scoped address and cannot be written by a retired ref', () => {
  const store = makeSessionStore();
  const ref = store.publish(ADDRESS, makeRepairArmedSession('default'));
  store.update(ref, {
    scriptPublication: {
      kind: 'repair',
      status: 'armed',
      boundary: 0,
      target: { kind: 'default', force: false },
      sourcePath: '/latest.ad',
    },
  });
  store.writeRepairTombstone(ref);
  assert.equal(store.readRepairTombstone(ADDRESS)?.owner, ADDRESS);
  assert.equal(store.readRepairTombstone(ADDRESS)?.sourcePath, '/latest.ad');
  assert.equal(store.readRepairTombstone('default'), undefined);
  store.retire(ref);
  store.clearRepairTombstone(ADDRESS);
  const successor = store.publish(ADDRESS, makeRepairArmedSession('default'));
  store.writeRepairTombstone(ref);
  assert.equal(store.readRepairTombstone(ADDRESS), undefined);
  assert.equal(store.requireCurrent(successor), successor.session);
});

test('test session publication uses its explicit scoped address', () => {
  const store = makeSessionStore();
  const session = makeSession('default');
  const ref = store.publish(ADDRESS, session);
  const stored = storeSessionForTest(store, session, ADDRESS);
  assert.equal(stored.lifetime, ref.lifetime);
  assert.equal(stored.session, session);
  assert.equal(store.get('default'), undefined);
  assert.equal(store.listRefs().length, 1);
});

test('colliding artifact directories cannot share or clear another address\u2019s repair tombstone', () => {
  const store = makeSessionStore();
  const collision = 'cwd_worktree_default';
  const ref = store.publish(ADDRESS, makeRepairArmedSession('default'));
  assert.equal(store.resolveSessionDir(ADDRESS), store.resolveSessionDir(collision));
  store.writeRepairTombstone(ref);
  assert.equal(store.readRepairTombstone(ADDRESS)?.owner, ADDRESS);
  assert.equal(store.readRepairTombstone(collision), undefined);
  store.clearRepairTombstone(collision);
  assert.equal(store.readRepairTombstone(ADDRESS)?.owner, ADDRESS);
  store.clearRepairTombstone(ADDRESS);
  assert.equal(store.readRepairTombstone(ADDRESS), undefined);
});

test('tombstone cleanup retains malformed evidence and removes an expired owned marker', () => {
  const store = makeSessionStore();
  const tombstonePath = resolveRepairTombstonePath(store.resolveSessionDir(ADDRESS));
  fs.mkdirSync(store.resolveSessionDir(ADDRESS), { recursive: true });
  fs.writeFileSync(tombstonePath, '{');
  store.clearRepairTombstone(ADDRESS);
  assert.equal(fs.readFileSync(tombstonePath, 'utf8'), '{');
  fs.writeFileSync(tombstonePath, JSON.stringify({ owner: ADDRESS, expiresAt: 0, reapedAt: 0 }));
  store.clearRepairTombstone(ADDRESS);
  assert.equal(fs.existsSync(tombstonePath), false);
});
