import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { test } from 'vitest';
import { readProcessCommand, readProcessStartTime } from './host-process.ts';

// #2376: native evidence regressions for the darwin observer — computed argv offsets keep the
// environment out, the birth bracket keeps scheduling transitions from reading as a new lifetime,
// and the bounded listing carries pid and ppid only.

const macosOnly = process.platform === 'darwin' ? test : test.skip;

type DarwinObserved = Readonly<{
  status: string;
  state: string;
  birth: string;
  command: string | null;
  commandOutcome: string;
}>;

function darwinObserver() {
  return createRequire(import.meta.url)(
    path.resolve(import.meta.dirname, '../../../../native/darwin-process-identity.node'),
  ) as {
    observe(pid: number): DarwinObserved;
    list(): ReadonlyArray<{ pid: number; ppid: number }>;
  };
}

macosOnly(
  'the argv offset is computed, so arguments parse exactly and the environment stays out',
  async () => {
    const secret = `agent-device-env-sentinel-${process.pid}`;
    const child = spawn('/bin/sleep', ['25'], {
      stdio: 'ignore',
      env: { ...process.env, AGENT_DEVICE_PROBE_SECRET: secret },
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const observed = darwinObserver().observe(child.pid!);
      assert.equal(observed.status, 'found');
      assert.equal(observed.commandOutcome, 'read');
      assert.equal(observed.command, '/bin/sleep 25');
      assert.ok(!observed.command?.includes(secret), 'no environment value may enter the command');
      // The public reads answer through the same validated observation.
      assert.equal(readProcessCommand(child.pid!), '/bin/sleep 25');
      assert.equal(readProcessStartTime(child.pid!), `macos:${observed.birth}`);
    } finally {
      child.kill();
      await once(child, 'exit');
    }
  },
);

macosOnly('an empty argv[0] parses as the empty argument it is, never as padding', async () => {
  const child = spawn('/bin/sleep', ['25'], { argv0: '', stdio: 'ignore' });
  try {
    await new Promise((resolve) => setTimeout(resolve, 300));
    const observed = darwinObserver().observe(child.pid!);
    assert.equal(observed.status, 'found');
    assert.equal(observed.command, ' 25');
  } finally {
    child.kill();
    await once(child, 'exit');
  }
});

macosOnly('scheduling transitions never read as a changed lifetime', async () => {
  const child = spawn(process.execPath, ['-e', 'while (true) Math.sqrt(Date.now());'], {
    stdio: 'ignore',
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 300));
    const first = darwinObserver().observe(child.pid!);
    assert.equal(first.status, 'found');
    for (let attempt = 0; attempt < 5; attempt++) {
      const again = darwinObserver().observe(child.pid!);
      assert.equal(again.status, 'found');
      assert.equal(again.birth, first.birth);
    }
  } finally {
    child.kill();
    await once(child, 'exit');
  }
});

macosOnly('the bounded listing names the child with its parent and carries no command', () => {
  const child = spawn('/bin/sleep', ['25', 'secret-arg'], { stdio: 'ignore' });
  try {
    const entries = darwinObserver().list();
    const entry = entries.find((candidate) => candidate.pid === child.pid);
    assert.ok(entry, 'the listing names the child');
    assert.equal(entry.ppid, process.pid);
    assert.ok(entries.length <= 32768, 'the listing stays bounded');
    assert.deepEqual(Object.keys(entry).sort(), ['pid', 'ppid']);
  } finally {
    child.kill();
  }
});
