import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'vitest';
import {
  isProcessZombie,
  listHostProcessIdentities,
  readDarwinIdentity,
  readHostProcessIdentityObservations,
  readProcessCommand,
  readProcessIdentityFacts,
  readProcessStartTime,
  registerDarwinIdentityObserver,
} from './host-process.ts';
import type { DarwinIdentityObservation, DarwinIdentityObserver } from './host-process-types.ts';

const macosOnly = process.platform === 'darwin' ? test : test.skip;

const BIRTH = '1797717675:293870';

function found(over: Partial<DarwinIdentityObservation> = {}): DarwinIdentityObservation {
  return {
    status: 'found',
    errno: '',
    state: 'S',
    birth: BIRTH,
    command: '/repo/dist/src/daemon.js',
    commandOutcome: 'read',
    commandErrno: '',
    ...over,
  };
}

macosOnly(
  'without a registered observer the process table answers the same typed shape',
  async () => {
    assert.equal(listHostProcessIdentities(), null, 'no plugin, no native listing');
    const child = spawn('/bin/sh', ['-c', 'read x'], { stdio: ['pipe', 'pipe', 'ignore'] });
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const identity = readDarwinIdentity(child.pid!);
      assert.equal(identity.outcome, 'observed');
      if (identity.outcome !== 'observed') return;
      assert.match(identity.startTime, /^posix:\d+$/, 'the ps lstart token');
      assert.equal(identity.command, '/bin/sh -c read x');
      assert.equal(identity.state.length > 0, true);
      assert.equal(readProcessStartTime(child.pid!), identity.startTime);
      assert.equal(readProcessCommand(child.pid!), '/bin/sh -c read x');
      assert.deepEqual(readHostProcessIdentityObservations([child.pid!]).get(child.pid!), {
        state: identity.state,
        startTime: identity.startTime,
      });
      const facts = await readProcessIdentityFacts(child.pid!);
      assert.equal(facts.startTime, identity.startTime);
      assert.equal(facts.command, '/bin/sh -c read x');
    } finally {
      child.kill();
      await once(child, 'exit');
    }
    assert.equal(readDarwinIdentity(-1).outcome, 'released');
  },
);

macosOnly(
  'the registered observer answers the identity reads and discloses its refusals',
  async () => {
    registerDarwinIdentityObserver({
      observe: (pid) =>
        pid === 7
          ? found({ state: 'Z', command: null, commandOutcome: 'denied', commandErrno: 'EPERM' })
          : found({ command: `argv of ${pid}` }),
      list: () => [
        { pid: 7, ppid: 1 },
        { pid: 8, ppid: 1 },
      ],
    });
    const identity = readDarwinIdentity(8);
    assert.deepEqual(identity, {
      outcome: 'observed',
      state: 'S',
      startTime: `macos:${BIRTH}`,
      command: 'argv of 8',
    });
    assert.equal(readProcessStartTime(8), `macos:${BIRTH}`);
    assert.equal(readProcessCommand(8), 'argv of 8');
    assert.equal(readProcessCommand(8, 'macos:other'), null);
    assert.equal(isProcessZombie(7), true);
    assert.deepEqual(await readProcessIdentityFacts(7), {
      startTime: `macos:${BIRTH}`,
      command: null,
      zombie: true,
    });
    assert.deepEqual(readHostProcessIdentityObservations([7]).get(7), {
      state: 'Z',
      startTime: `macos:${BIRTH}`,
    });
    const disclosed: unknown[] = [];
    assert.equal(
      readProcessCommand(7, `macos:${BIRTH}`, (failure) => disclosed.push(failure)),
      null,
    );
    assert.equal(disclosed.length, 1, 'the refusal discloses once');
    const failure = disclosed[0] as { error: Error & { code?: string }; tool: string };
    assert.equal(failure.tool, 'darwin-process-identity');
    assert.equal(failure.error.message, 'the command read answered denied');
    assert.equal(failure.error.code, 'EPERM');
    assert.deepEqual(listHostProcessIdentities(), [
      { pid: 7, ppid: 1, command: '' },
      { pid: 8, ppid: 1, command: '' },
    ]);
  },
);
