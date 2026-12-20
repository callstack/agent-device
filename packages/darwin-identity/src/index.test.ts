import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { beforeAll, test, vi } from 'vitest';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import darwinIdentityPlugin, { type DarwinIdentityObserver } from './index.ts';

const macosOnly = process.platform === 'darwin' ? test : test.skip;

const NATIVE_ARTIFACT = path.resolve(import.meta.dirname, '../native/darwin-process-identity.node');

// The root build does not compile the addon; the macOS tests build it once when it is missing,
// so a fresh checkout runs them without a separate package build.
beforeAll(() => {
  if (process.platform !== 'darwin' || fs.existsSync(NATIVE_ARTIFACT)) return;
  execFileSync(
    process.execPath,
    [path.resolve(import.meta.dirname, '../scripts/build-addon.mjs')],
    { stdio: 'inherit', timeout: 120_000 },
  );
});

// The parser fixtures read the artifact directly; every other consumer goes through the contract.
type AddonObserver = DarwinIdentityObserver & {
  parseBuffer(buffer: Uint8Array): { outcome: string; errno: string; command: string | null };
};

function addon(): AddonObserver {
  return createRequire(import.meta.url)(
    path.resolve(import.meta.dirname, '../native/darwin-process-identity.node'),
  ) as AddonObserver;
}

async function heldChild(command: string, args: string[]) {
  const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'ignore'] });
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
          const observed = addon().observe(child.pid!);
          assert.equal(observed.status, 'found', `${name} answers`);
          assert.equal(observed.commandOutcome, 'read');
          // The argv's space survives as an escape, so the join keeps its boundary.
          assert.equal(observed.command, `${name} -c read%20x`);
          assert.ok(!JSON.stringify(observed).includes(sentinel), 'no environment value leaks');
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
    const first = addon().observe(child.pid!);
    assert.equal(first.status, 'found');
    for (let attempt = 0; attempt < 5; attempt++) {
      const again = addon().observe(child.pid!);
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
    const entries = addon().list();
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
  'a zombie stays explicit: the state answers SZOMB and the argv read names nothing',
  async () => {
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
      const observed = addon().observe(zombiePid);
      assert.equal(observed.status, 'found');
      assert.equal(observed.state, 'Z');
      assert.equal(observed.command, null);
    } finally {
      holder.kill('SIGKILL');
      await once(holder, 'exit');
    }
  },
);

function bufferOf(head: number, segments: Array<string | Uint8Array>): Uint8Array {
  const argc = Buffer.alloc(4);
  argc.writeInt32LE(head);
  return new Uint8Array(Buffer.concat([argc, ...segments.map((segment) => Buffer.from(segment))]));
}

macosOnly('the parser reads exactly argc strings and rejects what it cannot prove', () => {
  const parsedOf = (buffer: Uint8Array) => addon().parseBuffer(buffer);
  // The short-path hazard: an empty argv[0] after a four-byte path reads as the empty argument it is.
  const hazard = parsedOf(bufferOf(2, ['./x\0', '\0\0\0\0', '\0', '123456\0', 'SENTINEL=leak\0']));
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

macosOnly('the joined command keeps argv boundaries reversible', () => {
  const parsedOf = (buffer: Uint8Array) => addon().parseBuffer(buffer);
  // ['a b', 'c'] and ['a', 'b c'] join to different commands: a space inside an argument is
  // an escape, never a separator.
  const split = parsedOf(bufferOf(2, ['/x\0', '\0\0\0\0\0', 'a b\0', 'c\0']));
  assert.equal(split.outcome, 'read');
  assert.equal(split.command, 'a%20b c');
  const merged = parsedOf(bufferOf(2, ['/x\0', '\0\0\0\0\0', 'a\0', 'b c\0']));
  assert.equal(merged.outcome, 'read');
  assert.equal(merged.command, 'a b%20c');
  // Literal escapes survive: '%' is itself escaped, so no decoded byte can collide with an
  // escape, and quotes and backslash keep their own.
  const literal = parsedOf(bufferOf(3, ['/x\0', '\0\0\0\0\0', '%20\0', 'a"b\\c\0', 'd\0']));
  assert.equal(literal.outcome, 'read');
  assert.equal(literal.command, '%2520 a%22b%5Cc d');
  // A daemon entry path with embedded whitespace cannot fake its suffix: the separator the
  // matchers require is a real argument boundary, never an escaped byte.
  const fake = parsedOf(bufferOf(1, ['/x\0', '\0\0\0\0\0', '/dist/src/daemon.js extra\0']));
  assert.equal(fake.outcome, 'read');
  assert.equal(fake.command, '/dist/src/daemon.js%20extra');
  // An apostrophe after the suffix cannot satisfy the boundary class either.
  const quote = parsedOf(bufferOf(1, ['/x\0', '\0\0\0\0\0', "/dist/src/daemon.js'extra\0"]));
  assert.equal(quote.outcome, 'read');
  assert.equal(quote.command, '/dist/src/daemon.js%27extra');
  // Non-ASCII UTF-8 escapes byte by byte, and invalid high bytes escape like any other.
  const utf8 = parsedOf(bufferOf(1, ['/x\0', '\0\0\0\0\0', 'caf\u00e9\0']));
  assert.equal(utf8.outcome, 'read');
  assert.equal(utf8.command, 'caf%C3%A9');
  const invalid = parsedOf(
    bufferOf(1, ['/x\0', '\0\0\0\0\0', new Uint8Array([0x80, 0xff, 0x7f, 0x41, 0x00])]),
  );
  assert.equal(invalid.outcome, 'read');
  assert.equal(invalid.command, '%80%FF%7FA');
  // DEL is a control byte like any other.
  const del = parsedOf(bufferOf(1, ['/x\0', '\0\0\0\0\0', 'a\u007fb\0']));
  assert.equal(del.outcome, 'read');
  assert.equal(del.command, 'a%7Fb');
  // An empty-only argv joins to the empty command; a trailing empty stays a trailing space.
  const emptyOnly = parsedOf(bufferOf(1, ['/x\0', '\0\0\0\0\0', '\0']));
  assert.equal(emptyOnly.outcome, 'read');
  assert.equal(emptyOnly.command, '');
  const trailing = parsedOf(bufferOf(2, ['/x\0', '\0\0\0\0\0', 'a\0', '\0']));
  assert.equal(trailing.outcome, 'read');
  assert.equal(trailing.command, 'a ');
  // Repeated calls with varying lengths never carry state between buffers.
  for (const [head, args, expected] of [
    [1, ['one\0'], 'one'],
    [2, ['one\0', 'two\0'], 'one two'],
    [3, ['one\0', 'two\0', 'three\0'], 'one two three'],
  ] as const) {
    const repeated = parsedOf(bufferOf(head, ['/x\0', '\0\0\0\0\0', ...args]));
    assert.equal(repeated.outcome, 'read');
    assert.equal(repeated.command, expected);
  }
});

macosOnly('the plugin contract answers the production observer beside the module', () => {
  const observer = darwinIdentityPlugin().contributes[0].createObserver();
  assert.equal(typeof observer.observe, 'function');
  assert.equal(typeof observer.list, 'function');
});

macosOnly('observe refuses pids that are not positive bounded whole numbers', () => {
  const observer = darwinIdentityPlugin().contributes[0].createObserver();
  for (const bad of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    0,
    -1,
    0.5,
    1.5,
    0x80000000,
    1e300,
  ]) {
    assert.throws(() => observer.observe(bad), TypeError, `pid ${String(bad)} is refused`);
  }
});

macosOnly('the sandbox that refuses /bin/ps still answers the identity read', () => {
  const dir = mkdtempForTestSync('agent-device-sandbox-identity-');
  const scriptPath = path.join(dir, 'identity-probe.mjs');
  fs.writeFileSync(
    scriptPath,
    `import { spawn } from 'node:child_process';
import { once } from 'node:events';
import darwinIdentityPlugin from ${JSON.stringify(path.resolve(import.meta.dirname, './index.ts'))};

const observer = darwinIdentityPlugin().contributes[0].createObserver();
const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], {
  stdio: ['pipe', 'ignore', 'ignore'],
});
await new Promise((resolve) => setTimeout(resolve, 300));

// The scenario must be real: the process-table tool is refused inside this sandbox. Node can
// report the refusal synchronously (uv_spawn) or through the error event; both prove it.
let psDenied = false;
try {
  const ps = spawn('/bin/ps', ['-o', 'lstart=', '-p', String(child.pid)], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve) => {
    ps.once('error', () => {
      psDenied = true;
      resolve(undefined);
    });
    ps.once('close', () => resolve(undefined));
  });
} catch {
  psDenied = true;
}

const observed = observer.observe(child.pid);
console.log(JSON.stringify({ psDenied, status: observed.status, birth: observed.birth, command: observed.command }));
child.stdin?.end();
await once(child, 'exit');
`,
  );

  let output: string;
  try {
    // The profile mirrors the core sandbox probe: it allows the world but refuses the one tool
    // this scenario must prove around, so the denial never depends on the host's defaults.
    output = execFileSync(
      'sandbox-exec',
      [
        '-p',
        '(version 1)(allow default)(deny process-exec (literal "/bin/ps"))',
        'node',
        '--experimental-strip-types',
        scriptPath,
      ],
      { encoding: 'utf8', timeout: 30_000 },
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const result = JSON.parse(output.trim().split('\n').at(-1) ?? '') as {
    psDenied: boolean;
    status: string;
    birth: string;
    command: string | null;
  };
  assert.equal(result.psDenied, true, 'the sandbox must refuse the /bin/ps spawn');
  assert.equal(result.status, 'found');
  assert.match(result.birth, /^[1-9]\d*:\d{1,6}$/, 'the seconds:remainder birth');
  assert.ok(
    result.command && result.command.length > 0,
    `expected the observer to answer the command from KERN_PROCARGS2, got ${result.command}`,
  );
});

test('the plugin declares its lazy claim and createObserver reads the artifact', () => {
  // Calling the factory never loads the addon; the claim is lazy until createObserver runs.
  const plugin = darwinIdentityPlugin();
  assert.equal(plugin.apiVersion, 3);
  const claim = plugin.contributes[0];
  assert.equal(claim.kind, 'darwin-identity');
  assert.equal(typeof claim.createObserver, 'function');

  if (process.platform === 'darwin') {
    // The beforeAll above builds the addon, so the load succeeds and the observer is callable.
    const observer = claim.createObserver();
    assert.equal(typeof observer.observe, 'function', 'Darwin loads the built addon');
    assert.equal(typeof observer.list, 'function');
  } else {
    // A non-Darwin host never loads the Darwin bundle: the artifact is absent (ENOENT) or
    // incompatible (ERR_DLOPEN_FAILED), never a silent wrong answer.
    assert.throws(
      () => claim.createObserver(),
      (error: unknown) => {
        const code = (error as { code?: unknown }).code;
        return code === 'ENOENT' || code === 'ERR_DLOPEN_FAILED';
      },
    );
  }
});

test('a missing artifact is reported as ENOENT, never a silent success', async () => {
  // A scoped mock makes the artifact read fail exactly as an unbuilt install would: the factory
  // still declares the claim, and createObserver surfaces ENOENT instead of answering nothing.
  vi.resetModules();
  vi.doMock('node:fs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:fs')>();
    return {
      ...actual,
      statSync: () => {
        const error = new Error('ENOENT: no such file or directory') as NodeJS.ErrnoException;
        error.code = 'ENOENT';
        throw error;
      },
    };
  });
  try {
    const { default: plugin } = await import('./index.ts');
    assert.equal(plugin().contributes[0].kind, 'darwin-identity');
    assert.throws(
      () => plugin().contributes[0].createObserver(),
      (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT',
    );
  } finally {
    vi.doUnmock('node:fs');
    vi.resetModules();
  }
});
