import { SessionCoordinator } from '../../../../core/session-store.ts';
import assert from 'node:assert/strict';
import { expect, test, vi } from 'vitest';
import { publishOpenSession } from '../session-open-state.ts';
import { makeSessionStore } from './session-open-runtime.fixtures.ts';
import { NO_BOOT_PROOF } from '../../../../__tests__/support/boot-ownership-fixtures.ts';
import type { CloseBootOwnership, SessionState } from '../../../../core/session-state.ts';
import {
  authoringPublication,
  makeIosSession,
} from '../../../../__tests__/support/session-factories.ts';
import { IOS_SIMULATOR } from '@agent-device/test-kit';
import { isSessionRecording } from '../../../../core/session-script-publication-capability.ts';

// --- #1533: a re-open cannot resurrect a terminal authoring lifecycle ---
//
// This surface used to decide recording on its own (`existingSession.recordSession || saveScript`),
// which is how an ABORTED lifecycle came back to life on a third `open --save-script`. Recording is
// now derived from the lifecycle, so the only thing left to pin here is that a re-open carries the
// publication state through untouched — it has no arming decision to get wrong.

function reopen(existingSession: ReturnType<typeof makeIosSession>) {
  const store = makeSessionStore();
  const ref = store.publish(existingSession.name, existingSession);
  return store.requireCurrent(
    publishOpenSession({
      req: { token: 't', command: 'open', positionals: [], session: existingSession.name },
      sessionStore: store,
      sessionName: existingSession.name,
      existingRef: ref,
      device: IOS_SIMULATOR,
      surface: 'app',
      appBundleId: 'com.example.other',
      bootOwnership: NO_BOOT_PROOF,
    }),
  );
}

function metroRoute(port: number) {
  const close = vi.fn(async () => {});
  return {
    deviceId: IOS_SIMULATOR.id,
    activePort: port,
    releases: new Map([[port, close]]),
    close,
  };
}

test('device publication retains a provisional route, then commits replacement and explicit clear', () => {
  const store = makeSessionStore();
  const first = metroRoute(8085);
  const replacement = metroRoute(8086);
  const open = {
    sessionStore: store,
    sessionName: 's',
    device: IOS_SIMULATOR,
    surface: 'app' as const,
    bootOwnership: NO_BOOT_PROOF,
  };
  const existingRef = publishOpenSession({
    ...open,
    req: firstOpenRequest(store),
    metro: { replace: first },
  });
  assert.equal(existingRef.session.metroForward?.activePort, 8085);
  const req = { token: 't', command: 'open', positionals: [], session: 's' };
  const provisional = publishOpenSession({ ...open, req, existingRef });
  assert.equal(provisional.session.metroForward?.activePort, 8085);
  const committed = publishOpenSession({
    ...open,
    req,
    existingRef: provisional,
    metro: { replace: replacement },
  });
  assert.equal(committed.session.metroForward?.activePort, 8086);
  const cleared = publishOpenSession({
    ...open,
    req,
    existingRef: committed,
    metro: { replace: undefined },
  });
  assert.equal(cleared.session.metroForward, undefined);
});

test('a retired device transition cannot overwrite the next session’s Metro route', async () => {
  const store = makeSessionStore();
  const retired = store.publish('s', makeIosSession('s'));
  assert.equal(store.retire(retired), true);
  const route = metroRoute(8086);
  const current = store.publish('s', makeIosSession('s', { metroForward: route }));
  expect(() =>
    store.updateOpenDevice(retired, IOS_SIMULATOR, NO_BOOT_PROOF, undefined, {
      replace: metroRoute(8085),
    }),
  ).toThrow(
    expect.objectContaining({
      code: 'COMMAND_FAILED',
      details: expect.objectContaining({ reason: 'session_lifetime_ended' }),
    }),
  );
  store.retire(current);
  await store.retryMetroCleanup();
  expect(route.close).toHaveBeenCalledTimes(1);
});

test('#1533: a re-open leaves an aborted authoring lifecycle aborted, and not recording', () => {
  const aborted = makeIosSession('s', { scriptPublication: authoringPublication('aborted') });

  const next = reopen(aborted);

  assert.deepEqual(next.scriptPublication, authoringPublication('aborted'));
  assert.equal(isSessionRecording(next), false);
});

test('a re-open carries an armed authoring lifecycle through unchanged', () => {
  const armed = makeIosSession('s', { scriptPublication: authoringPublication('armed') });

  const next = reopen(armed);

  assert.deepEqual(next.scriptPublication, authoringPublication('armed'));
  assert.equal(isSessionRecording(next), true);
});

test('a re-open of a session that never armed records nothing', () => {
  const next = reopen(makeIosSession('s'));

  assert.equal(next.scriptPublication, undefined);
  assert.equal(isSessionRecording(next), false);
});

test('a targeted re-open of an attached app takes ownership, so close terminates it again', () => {
  const attached = makeIosSession('s', {
    appBundleId: 'com.example.app',
    appProvenance: 'attached',
  });

  const next = reopen(attached);

  assert.equal(next.appBundleId, 'com.example.other');
  assert.equal(next.appProvenance, undefined);
});

// --- #4162: the boot-ownership fact belongs to the open that published it ---
//
// Ownership survives reopens of the same target. A replacement owns only its own boot.

/** One open of a fresh session under the given ownership answer. */
function firstOpen(bootOwnership: CloseBootOwnership) {
  const store = makeSessionStore();
  return publishOpenSession({
    req: firstOpenRequest(store),
    sessionStore: store,
    sessionName: 's',
    device: IOS_SIMULATOR,
    surface: 'app',
    bootOwnership,
  }).session;
}

test('#4162: an open whose selection reported the boot records it on the new session', () => {
  assert.equal(firstOpen('inferred').bootOwnership, 'inferred');
});

test('an open whose boot step proved the boot records it on the new session', () => {
  assert.equal(firstOpen('proved').bootOwnership, 'proved');
});

test.each([
  { bootOwnership: 'none', recorded: undefined },
  { bootOwnership: 'disproved', recorded: 'disproved' },
] as const)(
  '#4162: an open whose selection reported no boot records the member: %s',
  ({ bootOwnership, recorded }) => {
    assert.equal(firstOpen(bootOwnership).bootOwnership, recorded);
  },
);

const bootOwnershipFacts: readonly SessionState['bootOwnership'][] = [
  'proved',
  'inferred',
  undefined,
];

test.each([false, true])('replacement target owns only its own boot: %s', (replacementBooted) => {
  const store = makeSessionStore();
  const existing = makeIosSession('s', { bootOwnership: 'proved' });
  const ref = store.publish(existing.name, existing);
  const next = store.requireCurrent(
    publishOpenSession({
      req: { token: 't', command: 'open', positionals: [], session: existing.name },
      sessionStore: store,
      sessionName: existing.name,
      existingRef: ref,
      device: { ...IOS_SIMULATOR, id: 'replacement-simulator' },
      surface: 'app',
      bootOwnership: replacementBooted ? 'inferred' : 'none',
    }),
  );
  assert.equal(next.bootOwnership, replacementBooted ? 'inferred' : undefined);
});

test.each(bootOwnershipFacts)(
  '#4162: a re-open that reports a boot owns the device from then on',
  (priorOwnership) => {
    const store = makeSessionStore();
    const existing = makeIosSession(
      's',
      priorOwnership === undefined ? {} : { bootOwnership: priorOwnership },
    );
    const ref = store.publish(existing.name, existing);

    const next = store.requireCurrent(
      publishOpenSession({
        req: { token: 't', command: 'open', positionals: [], session: existing.name },
        sessionStore: store,
        sessionName: existing.name,
        existingRef: ref,
        device: IOS_SIMULATOR,
        surface: 'app',
        bootOwnership: 'inferred',
      }),
    );

    assert.equal(next.bootOwnership, 'inferred');
  },
);

test.each(bootOwnershipFacts)(
  '#4162: a re-open that reports no boot leaves the ownership unchanged',
  (priorOwnership) => {
    const store = makeSessionStore();
    const existing = makeIosSession(
      's',
      priorOwnership === undefined ? {} : { bootOwnership: priorOwnership },
    );
    const ref = store.publish(existing.name, existing);

    const next = store.requireCurrent(
      publishOpenSession({
        req: { token: 't', command: 'open', positionals: [], session: existing.name },
        sessionStore: store,
        sessionName: existing.name,
        existingRef: ref,
        device: IOS_SIMULATOR,
        surface: 'app',
        bootOwnership: NO_BOOT_PROOF,
      }),
    );

    assert.equal(next.bootOwnership, priorOwnership);
  },
);

test('#4791: an open the platform disproved records no boot and the reason close reports', () => {
  const store = makeSessionStore();
  const next = publishOpenSession({
    req: firstOpenRequest(store),
    sessionStore: store,
    sessionName: 's',
    device: IOS_SIMULATOR,
    surface: 'app',
    bootOwnership: 'disproved',
  }).session;

  assert.equal(next.bootOwnership, 'disproved');
});

test('#4791: a re-open that proves its own boot clears the earlier disproved one', () => {
  const store = makeSessionStore();
  const existing = makeIosSession('s', { bootOwnership: 'disproved' });
  const ref = store.publish(existing.name, existing);

  const next = store.requireCurrent(
    publishOpenSession({
      req: { token: 't', command: 'open', positionals: [], session: existing.name },
      sessionStore: store,
      sessionName: existing.name,
      existingRef: ref,
      device: IOS_SIMULATOR,
      surface: 'app',
      bootOwnership: 'proved',
    }),
  );

  // The device went down and this open really brought it up: close owes the stop, not the warning.
  assert.equal(next.bootOwnership, 'proved');
});

test('#4791: a re-open that proves nothing keeps the disproved boot on record', () => {
  // The same foreign boot is still running — readiness finds it up and answers nothing new — so a
  // later plain close must keep warning about it, whether this re-open then succeeds or fails.
  const store = makeSessionStore();
  const existing = makeIosSession('s', { bootOwnership: 'disproved' });
  const ref = store.publish(existing.name, existing);

  const next = store.requireCurrent(
    publishOpenSession({
      req: { token: 't', command: 'open', positionals: [], session: existing.name },
      sessionStore: store,
      sessionName: existing.name,
      existingRef: ref,
      device: IOS_SIMULATOR,
      surface: 'app',
      bootOwnership: NO_BOOT_PROOF,
    }),
  );

  assert.equal(next.bootOwnership, 'disproved');
});

test('#4791: a disproved re-open cannot take back a boot an earlier open of the same device proved', () => {
  const store = makeSessionStore();
  const existing = makeIosSession('s', { bootOwnership: 'proved' });
  const ref = store.publish(existing.name, existing);

  const next = store.requireCurrent(
    publishOpenSession({
      req: { token: 't', command: 'open', positionals: [], session: existing.name },
      sessionStore: store,
      sessionName: existing.name,
      existingRef: ref,
      device: IOS_SIMULATOR,
      surface: 'app',
      bootOwnership: 'disproved',
    }),
  );

  // Close stops on the preserved proof, so it must not also report a stop it withheld.
  assert.equal(next.bootOwnership, 'proved');
});

function firstOpenRequest(store: ReturnType<typeof makeSessionStore>) {
  const req = { token: 't', command: 'open', positionals: [], session: 's' };
  return { ...req, internal: { openSlot: new SessionCoordinator(store).reserve(req, 's') } };
}
