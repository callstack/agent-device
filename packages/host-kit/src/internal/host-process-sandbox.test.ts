import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, test } from 'vitest';
import { mkdtempForTestSync } from './tmp-dir.fixtures.ts';

// #2376: under the macOS sandbox profile from the issue, the `/bin/ps` spawn is refused while the
// in-process proc_pidinfo observation still answers. This drives the production reader through a
// real `sandbox-exec` run on a synthetic owned child.
const darwinOnly = process.platform === 'darwin' ? test : test.skip;

const scratchDirs: string[] = [];
afterEach(() => {
  for (const dir of scratchDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

darwinOnly('the sandbox that refuses /bin/ps still answers the identity read', () => {
  const dir = mkdtempForTestSync('agent-device-sandbox-identity-');
  scratchDirs.push(dir);
  const scriptPath = path.join(dir, 'identity-probe.ts');
  fs.writeFileSync(
    scriptPath,
    `import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readProcessCommand, readProcessStartTime } from ${JSON.stringify(path.resolve(import.meta.dirname, '../process.ts'))};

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

const token = readProcessStartTime(child.pid!);
const command = readProcessCommand(child.pid!);
console.log(JSON.stringify({ psDenied, token, command }));
child.stdin?.end();
await once(child, 'exit');
`,
  );

  const output = execFileSync(
    'sandbox-exec',
    ['-p', '(version 1)(allow default)', 'node', '--experimental-strip-types', scriptPath],
    { encoding: 'utf8', timeout: 30_000 },
  );
  const result = JSON.parse(output.trim().split('\n').at(-1) ?? '') as {
    psDenied: boolean;
    token: string | null;
    command: string | null;
  };
  assert.equal(result.psDenied, true, 'the sandbox must refuse the /bin/ps spawn');
  assert.ok(
    result.token?.startsWith('macos:') && /^macos:\d+:\d{1,6}$/.test(result.token),
    `expected the owner to answer with a birth token, got ${result.token}`,
  );
  assert.ok(
    result.command && result.command.length > 0,
    `expected the owner to answer the command from KERN_PROCARGS2, got ${result.command}`,
  );
});
