import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runBuiltCliJson } from './cli-json.ts';
import { cleanupSession, createContext, runStep } from './ios-simulator-e2e/live-harness.ts';

test(
  'a cold native iPhone session opens the fixture Settings tab on the first press without XCTest',
  {
    skip: process.env.AGENT_DEVICE_IOS_E2E !== '1' && 'Requires the iOS simulator smoke fixture',
  },
  async (t) => {
    const context = createContext();
    const root = await mkdtemp(path.join(tmpdir(), 'native-first-press-'));
    const launches = path.join(root, 'launches.log');
    const observer = new URL('./ios-simulator-e2e/native-launches.mjs', import.meta.url);
    context.stateDir = path.join(root, 'state');
    context.env = {
      ...context.env,
      AGENT_DEVICE_STATE_DIR: context.stateDir,
      AGENT_DEVICE_IOS_SIMULATOR_NATIVE_ONLY: '1',
      NODE_OPTIONS: [context.env.NODE_OPTIONS, `--import=${observer.href}`]
        .filter(Boolean)
        .join(' '),
      NATIVE_LAUNCH_LOG: launches,
    };
    async function stop() {
      const result = await runBuiltCliJson(
        ['daemon', 'stop', '--state-dir', context.stateDir, '--clean', '--json'],
        context.env,
      );
      assert.equal(result.json?.data?.clean, true, result.stdout + result.stderr);
    }
    t.after(async () => {
      try {
        await cleanupSession(context);
      } finally {
        await stop();
        await rm(root, { recursive: true, force: true });
      }
    });
    await runStep(context, 'install fixture', ['install', context.appPath]);
    await stop();
    await rm(launches, { force: true });
    const opened = await runStep(context, 'cold native open', [
      'open',
      context.appId,
      '--relaunch',
      '--no-snapshot',
    ]);
    assert.equal(opened.json?.data?.appBundleId, context.appId);
    assert.equal(opened.json.data.snapshot, undefined);
    assert.equal(opened.json.data.initialSnapshotError, undefined);
    // A wait or snapshot here would consume the first-screen comparison before the press.
    await runStep(context, 'press Settings immediately', ['press', 'label="Settings"'], {
      reattemptInfrastructureMiss: undefined,
    });
    await runStep(context, 'verify the destination', [
      'wait',
      'id="settings-title" visible=true',
      '10000',
    ]);
    const started = (await readFile(launches, 'utf8')).trim().split('\n');
    // A slowly loading app can outlive the sender's idle lease.
    assert.deepEqual(new Set(started), new Set(['simulator-input', 'snapshot-bridge']));
  },
);
