import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import {
  resolveSessionNetworkCaptureDataPath,
  resolveSessionNetworkCapturePath,
} from '@agent-device/daemon-contracts/session-artifact-paths';
import { makeSession } from '../../__tests__/support/session-factories.ts';
import { makeSessionStore } from '../../__tests__/support/store-factory.ts';

const ADDRESS = 'cwd:worktree:default';

test('a session end removes the network capture its worker publishes, and nothing else', () => {
  const store = makeSessionStore();
  const ref = store.publish(ADDRESS, makeSession('default'));
  const sessionDir = store.ensureSessionDir(ADDRESS);
  const capturePath = resolveSessionNetworkCapturePath(sessionDir);
  const dataPath = resolveSessionNetworkCaptureDataPath(sessionDir);
  fs.writeFileSync(capturePath, '{}');
  fs.writeFileSync(dataPath, '{}');
  fs.writeFileSync(path.join(sessionDir, 'runner.log'), 'kept');

  assert.equal(store.retire(ref), true);

  assert.equal(fs.existsSync(capturePath), false);
  assert.equal(fs.existsSync(dataPath), false);
  assert.equal(fs.existsSync(path.join(sessionDir, 'runner.log')), true);
});
