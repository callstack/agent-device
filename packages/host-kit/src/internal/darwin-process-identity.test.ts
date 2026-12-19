import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { mkdtempForTestSync } from './tmp-dir.fixtures.ts';
import {
  isProcessZombie,
  readHostProcessIdentityObservations,
  readProcessCommand,
  readProcessIdentityFacts,
  readProcessStartTime,
} from './host-process.ts';

// #2376: the darwin observer's evidence regressions — computed argv offsets keep the
// environment out, the double read rejects a collection that races an exec, and malformed or
// truncated buffers are rejected before any pointer advances. Reader-side tests run on real
// synthetic children: Darwin identity never consults the process table.

const macosOnly = process.platform === 'darwin' ? test : test.skip;

type DarwinObserved = Readonly<{
  status: string;
  errno: string;
  state: string;
  birth: string;
  command: string | null;
  commandOutcome: string;
  commandErrno: string;
}>;

function darwinObserver() {
  return createRequire(import.meta.url)(
    path.resolve(import.meta.dirname, '../../../../native/darwin-process-identity.node'),
  ) as {
    observe(pid: number): DarwinObserved;
    list(): ReadonlyArray<{ pid: number; ppid: number }>;
    parseBuffer(buffer: Uint8Array): { outcome: string; errno: string; command: string | null };
  };
}

async function heldChild(args: string[], env: Record<string, string>) {
  const child = spawn('/bin/sh', args, { stdio: ['pipe', 'pipe', 'ignore'], env });
  await new Promise((resolve) => setTimeout(resolve, 300));
  return child;
}

macosOnly(
  'a controlled shell child answers its exact argv with only the synthetic environment',
  async () => {
    const sentinel = `agent-device-sentinel-${process.pid}`;
    const child = await heldChild(['-c', 'read x'], { AGENT_DEVICE_PROBE: sentinel });
    try {
      const observed = darwinObserver().observe(child.pid!);
      assert.equal(observed.status, 'found');
      assert.equal(observed.commandOutcome, 'read');
      assert.equal(observed.command, '/bin/sh -c read x');
      assert.ok(!JSON.stringify(observed).includes(sentinel), 'no environment value leaks');
      assert.equal(readProcessCommand(child.pid!), '/bin/sh -c read x');
      assert.equal(readProcessStartTime(child.pid!), `macos:${observed.birth}`);
    } finally {
      child.kill();
      await once(child, 'exit');
    }
  },
);

macosOnly('path lengths below and on the eight-byte region parse exactly', async () => {
  // './xxxx' (span 7) and './xxxxx' (span 8) sit below and on XNU's eight-byte path region.
  const dir = mkdtempForTestSync('agent-device-2376-bounds-');
  try {
    for (const name of ['./xxxx', './xxxxx']) {
      fs.symlinkSync('/bin/sh', path.join(dir, name.slice(2)));
      const child = spawn(name, ['-c', 'read x'], {
        cwd: dir,
        stdio: ['pipe', 'pipe', 'ignore'],
        env: { AGENT_DEVICE_PROBE: 'sentinel' },
      });
      try {
        await new Promise((resolve) => setTimeout(resolve, 300));
        const observed = darwinObserver().observe(child.pid!);
        assert.equal(observed.status, 'found', `${name} answers`);
        assert.equal(observed.command, `${name} -c read x`);
      } finally {
        child.kill();
        await once(child, 'exit');
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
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

macosOnly(
  'a live child answers the reader without the process table, and a zombie stays explicit',
  async () => {
    const child = await heldChild(['-c', 'read x'], {});
    try {
      const observed = darwinObserver().observe(child.pid!);
      assert.equal(readProcessStartTime(child.pid!), `macos:${observed.birth}`);
      assert.deepEqual(readHostProcessIdentityObservations([child.pid!]).get(child.pid!), {
        state: observed.state,
        startTime: `macos:${observed.birth}`,
      });
    } finally {
      child.kill();
      await once(child, 'exit');
    }
    // A perl holder forks a child that exits by itself and sleeps without wait: a true zombie.
    const holder = spawn(
      '/bin/sh',
      ['-c', `/usr/bin/perl -e '$|=1; $p=fork(); exit 0 if !$p; print "$p\\n"; sleep 4;'`],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    try {
      const [pidLine] = await once(holder.stdout!, 'data');
      const zombiePid = Number(pidLine.toString().trim());
      await new Promise((resolve) => setTimeout(resolve, 600));
      // KERN_PROC_PID answers the explicit SZOMB state; the argv read names nothing for it.
      const observed = darwinObserver().observe(zombiePid);
      assert.equal(observed.status, 'found');
      assert.equal(observed.state, 'Z');
      assert.equal(observed.command, null);
      assert.equal(readProcessStartTime(zombiePid), `macos:${observed.birth}`);
      assert.equal(isProcessZombie(zombiePid), true);
      assert.deepEqual(await readProcessIdentityFacts(zombiePid), {
        startTime: `macos:${observed.birth}`,
        command: null,
        zombie: true,
      });
    } finally {
      holder.kill('SIGKILL');
      await once(holder, 'exit');
    }
  },
);

function bufferOf(head: number, segments: string[]): Uint8Array {
  const argc = Buffer.alloc(4);
  argc.writeInt32LE(head);
  return new Uint8Array(Buffer.concat([argc, ...segments.map((segment) => Buffer.from(segment))]));
}

test.each([
  [
    'the short-path hazard: an empty argv[0] after a four-byte path',
    bufferOf(2, ['./x\0', '\0\0\0\0', '\0', '123456\0', 'SENTINEL=leak\0']),
    { outcome: 'read', command: ' 123456' },
  ],
  [
    'an internal empty argument stays empty',
    bufferOf(3, ['/x\0', '\0\0\0\0\0', 'a\0', '\0', 'b\0']),
    { outcome: 'read', command: 'a  b' },
  ],
  [
    'an argc reaching past the buffer is malformed',
    bufferOf(5, ['/x\0', '\0\0\0\0\0', 'a\0']),
    { outcome: 'malformed', command: null },
  ],
  [
    'a missing path terminator is malformed',
    bufferOf(2, ['aaaaaaaaaaaaaaaa']),
    { outcome: 'malformed', command: null },
  ],
  [
    'inconsistent padding is malformed',
    bufferOf(2, ['./x\0', '\0A\0\0\0', '\0', 'a\0']),
    { outcome: 'malformed', command: null },
  ],
  [
    'a string truncated by the tail is malformed',
    bufferOf(2, ['/x\0', '\0\0\0\0\0', 'ab\0', 'c']),
    { outcome: 'malformed', command: null },
  ],
  [
    'argc zero is malformed',
    bufferOf(0, ['/x\0', '\0\0\0\0\0\0\0\0', 'a\0']),
    { outcome: 'malformed', command: null },
  ],
  ['a negative argc is malformed', bufferOf(-1, ['/x\0']), { outcome: 'malformed', command: null }],
  [
    'an absurd argc is malformed',
    bufferOf(5000, ['/x\0']),
    { outcome: 'malformed', command: null },
  ],
] as const)('parseBuffer rejects what it cannot prove: %s', (_label, buffer, expected) => {
  const parsed = darwinObserver().parseBuffer(buffer);
  assert.equal(parsed.outcome, expected.outcome);
  assert.equal(parsed.command, expected.command);
  assert.ok(!parsed.command?.includes('leak'), 'no environment value enters the command');
});
