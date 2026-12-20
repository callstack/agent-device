import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { mkdtempForTestSync } from './tmp-dir.fixtures.ts';

const darwinOnly = process.platform === 'darwin' ? test : test.skip;

darwinOnly(
  'the sandbox that refuses /bin/ps fails the identity read with its typed refusal',
  () => {
    const dir = mkdtempForTestSync('agent-device-sandbox-refusal-');
    const scriptPath = path.join(dir, 'refusal-probe.ts');
    fs.writeFileSync(
      scriptPath,
      `import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  classifyProcessIdentityReadFailure,
  readProcessCommand,
  readProcessStartTime,
} from ${JSON.stringify(path.resolve(import.meta.dirname, '../process.ts'))};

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

let refusal;
const token = readProcessStartTime(child.pid, (failure) => {
  refusal ??= failure;
});
const command = readProcessCommand(child.pid, undefined, (failure) => {
  refusal ??= failure;
});
console.log(JSON.stringify({
  psDenied,
  token,
  command,
  refusal: refusal === undefined ? null : classifyProcessIdentityReadFailure(refusal),
}));
child.stdin?.end();
await once(child, 'exit');
`,
    );

    let output: string;
    try {
      // The profile allows the world but refuses the one tool this scenario needs, so the denial is
      // produced by the test itself on every host, whatever earlier reads answered.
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
      token: string | null;
      command: string | null;
      refusal: { reason: string; tool: string; errno?: string } | null;
    };
    assert.equal(result.psDenied, true, 'the sandbox must refuse the /bin/ps spawn');
    assert.equal(result.token, null, 'a refused read answers nothing');
    assert.equal(result.command, null);
    assert.equal(
      result.refusal?.reason,
      'process-identity-read-denied',
      'the refusal classifies the host denial with its evidence',
    );
    assert.equal(result.refusal?.tool, '/bin/ps');
    assert.match(result.refusal?.errno ?? '', /^E(PERM|NOENT)$/);
  },
);
