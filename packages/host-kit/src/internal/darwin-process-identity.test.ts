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
import { loadDarwinIdentityObserver, loadDarwinIdentityObserverFrom } from './exec.ts';
import type { DarwinIdentityObserver } from './host-process-types.ts';

// #2376: the darwin observer's evidence regressions, on real synthetic children.

const macosOnly = process.platform === 'darwin' ? test : test.skip;

function darwinObserver() {
  return createRequire(import.meta.url)(
    path.resolve(import.meta.dirname, '../../../../native/darwin-process-identity.node'),
  ) as DarwinIdentityObserver & {
    parseBuffer(buffer: Uint8Array): { outcome: string; errno: string; command: string | null };
  };
}

async function heldChild(command: string, args: string[], env: Record<string, string> = {}) {
  const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'ignore'], env });
  await new Promise((resolve) => setTimeout(resolve, 300));
  return child;
}

macosOnly(
  'a controlled child answers its exact argv, below and on the eight-byte region, with only the synthetic environment',
  async () => {
    // './xxxx' (span 7) and './xxxxx' (span 8) sit below and on XNU's eight-byte path region.
    const sentinel = `agent-device-sentinel-${process.pid}`;
    const dir = mkdtempForTestSync('agent-device-2376-bounds-');
    try {
      for (const name of ['/bin/sh', './xxxx', './xxxxx']) {
        if (name.startsWith('./')) fs.symlinkSync('/bin/sh', path.join(dir, name.slice(2)));
        const child = spawn(name, ['-c', 'read x'], {
          cwd: dir,
          stdio: ['pipe', 'pipe', 'ignore'],
          env: { AGENT_DEVICE_PROBE: sentinel },
        });
        try {
          await new Promise((resolve) => setTimeout(resolve, 300));
          const observed = darwinObserver().observe(child.pid!);
          assert.equal(observed.status, 'found', `${name} answers`);
          assert.equal(observed.commandOutcome, 'read');
          assert.equal(observed.command, `${name} -c read x`);
          assert.ok(!JSON.stringify(observed).includes(sentinel), 'no environment value leaks');
          const disclosed: unknown[] = [];
          const answered = readProcessCommand(child.pid!, undefined, (f) => disclosed.push(f));
          assert.equal(answered, `${name} -c read x`);
          assert.deepEqual(disclosed, [], 'a successful verification emits no refusal observation');
          assert.equal(readProcessStartTime(child.pid!), `macos:${observed.birth}`);
        } finally {
          child.kill();
          await once(child, 'exit');
        }
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

macosOnly('scheduling transitions never read as a changed lifetime', async () => {
  const child = await heldChild(process.execPath, ['-e', 'while (true) Math.sqrt(Date.now());']);
  try {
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
    const child = await heldChild('/bin/sh', ['-c', 'read x']);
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
      // The zombie's refused command read is observed at its matching birth.
      const disclosed: unknown[] = [];
      const refusedCommand = readProcessCommand(zombiePid, `macos:${observed.birth}`, (f) =>
        disclosed.push(f),
      );
      assert.equal(refusedCommand, null);
      assert.equal(disclosed.length, 1);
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

// The parser fixtures need the addon, which only a darwin build produces.
test.describe.skipIf(process.platform !== 'darwin')('parseBuffer fixtures', () => {
  test('the parser reads exactly argc strings and rejects what it cannot prove', () => {
    const parsedOf = (buffer: Uint8Array) => darwinObserver().parseBuffer(buffer);
    // The short-path hazard: an empty argv[0] after a four-byte path reads as the empty argument it is.
    const hazard = parsedOf(
      bufferOf(2, ['./x\0', '\0\0\0\0', '\0', '123456\0', 'SENTINEL=leak\0']),
    );
    assert.equal(hazard.outcome, 'read');
    assert.equal(hazard.command, ' 123456');
    assert.ok(!hazard.command?.includes('leak'), 'no environment value enters the command');
    const inner = parsedOf(bufferOf(3, ['/x\0', '\0\0\0\0\0', 'a\0', '\0', 'b\0']));
    assert.equal(inner.outcome, 'read');
    assert.equal(inner.command, 'a  b');
    // Every malformed buffer is rejected before any pointer advances, naming no command.
    const malformed = [
      ['an empty executable path', bufferOf(2, ['\0', '\0\0\0\0\0\0\0', 'a\0'])],
      ['an argc reaching past the buffer', bufferOf(5, ['/x\0', '\0\0\0\0\0', 'a\0'])],
      ['a missing path terminator', bufferOf(2, ['aaaaaaaaaaaaaaaa'])],
      ['inconsistent padding', bufferOf(2, ['./x\0', '\0A\0\0\0', '\0', 'a\0'])],
      ['a string truncated by the tail', bufferOf(2, ['/x\0', '\0\0\0\0\0', 'ab\0', 'c'])],
      ['argc zero', bufferOf(0, ['/x\0', '\0\0\0\0\0\0\0\0', 'a\0'])],
      ['a negative argc', bufferOf(-1, ['/x\0'])],
      ['an absurd argc', bufferOf(5000, ['/x\0'])],
    ] as const;
    for (const [label, buffer] of malformed) {
      const parsed = parsedOf(buffer);
      assert.equal(parsed.outcome, 'malformed', label);
      assert.equal(parsed.command, null, label);
    }
  });
});

test('the loader types an absent artifact and a broken binary distinctly', () => {
  const dir = mkdtempForTestSync('agent-device-2376-loader-');
  try {
    const absent = loadDarwinIdentityObserverFrom(path.join(dir, 'absent.node'));
    assert.ok('failure' in absent, 'a missing artifact is a failure');
    assert.equal((absent.failure.error as NodeJS.ErrnoException).code, 'ENOENT');
    const broken = path.join(dir, 'darwin-process-identity.node');
    fs.writeFileSync(broken, 'not a mach-o bundle');
    const load = loadDarwinIdentityObserverFrom(broken);
    assert.ok('failure' in load, 'a present artifact that will not load is a failure');
    assert.notEqual((load.failure.error as NodeJS.ErrnoException).code, 'ENOENT');
    assert.equal(load.failure.tool, 'darwin-process-identity');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

macosOnly('the production lookup resolves the built artifact from the source layout', () => {
  assert.ok('observer' in loadDarwinIdentityObserver());
});
