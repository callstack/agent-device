import { test, expect } from 'vitest';
import fs from 'node:fs';
import { makeSessionStore } from '../../__tests__/support/store-factory.ts';
import { makeIosSession } from '../../__tests__/support/session-factories.ts';
import {
  flushDiagnosticsToSessionFile,
  withDiagnosticsScope,
} from '@agent-device/host-kit/diagnostics';
import { createDaemonRuntimeSessionStore } from '../runtime-session.ts';
import { activateCompleteRefFrame, activatePartialRefFrame, expireRefFrame } from '../ref-frame.ts';
import type { CommandSessionRecord } from '@agent-device/contracts/runtime-contract';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { makeSnapshotState } from '@agent-device/selectors/snapshot-geometry-fixtures';

test('createDaemonRuntimeSessionStore hides non-matching sessions and scopes writes', async () => {
  const previousHome = process.env.HOME;
  const tempHome = mkdtempForTestSync('agent-device-runtime-session-home-');
  const session = makeIosSession('qa-ios');
  const writes: CommandSessionRecord[] = [];
  const sessionStore = makeSessionStore();
  const ref = sessionStore.publish(session.name, session);
  const store = createDaemonRuntimeSessionStore({
    sessionName: 'qa-ios',
    sessionStore,
    ref,
    recordOptions: { includeSnapshot: true },
    setRecord: (record) => {
      writes.push(record);
    },
  });

  process.env.HOME = tempHome;
  try {
    expect(await store.get('other')).toBeUndefined();
    expect(await store.get('qa-ios')).toMatchObject({ name: 'qa-ios' });

    const record = { name: 'qa-ios', appBundleId: 'com.example.app' };
    await store.set(record);
    const diagnosticsPath = await withDiagnosticsScope(
      { session: 'qa-ios', command: 'snapshot' },
      async () => {
        await store.set({ name: 'other', appBundleId: 'com.example.other' });
        return flushDiagnosticsToSessionFile({ force: true })?.path;
      },
    );

    expect(writes).toEqual([record]);
    expect(diagnosticsPath).toEqual(expect.any(String));
    const rows = fs
      .readFileSync(diagnosticsPath as string, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(rows).toContainEqual(
      expect.objectContaining({
        level: 'warn',
        phase: 'runtime_session_write_skipped',
        data: { expected: 'qa-ios', received: 'other' },
      }),
    );
  } finally {
    process.env.HOME = previousHome;
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
});

test('runtime projections follow rebuilds and reject writes after their lifetime ends', async () => {
  const sessionStore = makeSessionStore();
  const address = 'cwd:runtime:default';
  const ref = sessionStore.publish(address, makeIosSession('default'));
  const writes: string[] = [];
  const runtime = createDaemonRuntimeSessionStore({
    sessionName: address,
    sessionStore,
    ref,
    setRecord: (_record, current) => {
      writes.push(current!.appName!);
    },
  });
  sessionStore.update(ref, { appName: 'Rebuilt' });
  expect(await runtime.get(address)).toMatchObject({ appName: 'Rebuilt' });
  await runtime.set({ name: address });
  expect(writes).toEqual(['Rebuilt']);
  sessionStore.retire(ref);
  const successor = sessionStore.publish(
    address,
    makeIosSession('default', { appName: 'Successor' }),
  );
  expect(await runtime.get(address)).toBeUndefined();
  expect(() => runtime.set({ name: address })).toThrowError(
    expect.objectContaining({
      details: expect.objectContaining({ reason: 'session_lifetime_ended' }),
    }),
  );
  expect(writes).toEqual(['Rebuilt']);
  expect(sessionStore.requireCurrent(successor)).toBe(successor.session);
});

test('runtime session records expose refFrameComplete only for active complete frames', async () => {
  const sessionStore = makeSessionStore();
  const snapshot = makeSnapshotState([
    {
      index: 0,
      depth: 0,
      type: 'Application',
      rect: { x: 0, y: 0, width: 400, height: 800 },
      hittable: true,
    },
    {
      index: 1,
      depth: 1,
      parentIndex: 0,
      type: 'Button',
      label: 'Continue',
      rect: { x: 20, y: 200, width: 360, height: 48 },
      hittable: true,
    },
  ]);
  const session = makeIosSession('frame-test', { snapshot });
  activateCompleteRefFrame(session);
  const ref = sessionStore.publish(session.name, session);
  const store = createDaemonRuntimeSessionStore({
    sessionName: session.name,
    sessionStore,
    ref,
    recordOptions: { includeSnapshot: true },
    setRecord: () => {},
  });

  expect(await store.get(session.name)).toMatchObject({
    refFrameSnapshot: snapshot,
    refFrameComplete: true,
  });

  activatePartialRefFrame(session, new Set(['e2']), 'partial');
  expect(await store.get(session.name)).toMatchObject({
    refFrameSnapshot: snapshot,
    refFrameComplete: false,
  });

  activateCompleteRefFrame(session);
  expireRefFrame(session);
  expect(await store.get(session.name)).toMatchObject({
    refFrameSnapshot: snapshot,
    refFrameComplete: false,
  });
});
