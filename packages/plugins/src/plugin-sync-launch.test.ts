import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test, vi } from 'vitest';
import { mkdtempForTestSync, pluginHome } from '@agent-device/test-kit';
import { withPluginLaunchLock } from './plugin-sync.ts';

vi.mock('@agent-device/host-kit/version', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/host-kit/version')>()),
  readVersion: () => '0.22.2',
}));

const CORE = '0.22.2';
const LIMRUN = '@agent-device/limrun';
const repoRoot = path.resolve(import.meta.dirname, '../../..');

/** A stand-in npm that signals it started, then installs Limrun once the test releases it. */
function heldNpm(bin: string, marks: string) {
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(
    path.join(bin, 'npm'),
    `#!/bin/sh
touch "${marks}/started"
while [ ! -f "${marks}/release" ]; do sleep 0.05; done
dir="node_modules/${LIMRUN}"
mkdir -p "$dir"
printf '%s' '{"name":"${LIMRUN}","version":"${CORE}","type":"module","agent-device":{"apiVersion":3,"provider":"limrun"},"exports":{"./agent-device":{"import":"./plugin.mjs"}}}' > "$dir/package.json"
echo 'export default () => ({});' > "$dir/plugin.mjs"
echo '{}'
`,
    { mode: 0o755 },
  );
}

function selectOlderLimrun(home: string): string {
  const installation = crypto.randomUUID();
  const directory = path.join(home, 'plugins', installation, 'node_modules', LIMRUN);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'package.json'),
    JSON.stringify({ name: LIMRUN, version: '0.22.1' }),
  );
  fs.writeFileSync(
    path.join(home, 'config.json'),
    JSON.stringify({ plugins: { [LIMRUN]: { installation } } }),
  );
  return installation;
}

async function waitFor(file: string): Promise<void> {
  while (!fs.existsSync(file)) await new Promise((resolve) => setTimeout(resolve, 20));
}

test.skipIf(process.platform === 'win32')(
  'a cold launch racing a held npm in another process composes the committed set',
  { timeout: 30_000 },
  async () => {
    const { home, env } = pluginHome();
    const older = selectOlderLimrun(home);
    const marks = mkdtempForTestSync('plugin-sync-marks-');
    const bin = path.join(marks, 'bin');
    heldNpm(bin, marks);
    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { prepareInstalledPlugins } = await import('@agent-device/plugins/plugin-sync');
         const result = await prepareInstalledPlugins({ env: process.env }, { core: '${CORE}' });
         process.stdout.write(result.kind);`,
      ],
      {
        cwd: repoRoot,
        env: { ...process.env, ...env, PATH: `${bin}${path.delimiter}${process.env.PATH}` },
        stdio: ['ignore', 'pipe', 'inherit'],
      },
    );
    let output = '';
    child.stdout.on('data', (chunk) => (output += String(chunk)));
    const exited = new Promise((resolve) => child.on('exit', resolve));
    await waitFor(path.join(marks, 'started'));

    // A cold close that needs a daemon launches while the other process's npm is held.
    const launch = withPluginLaunchLock(env, async () => {
      const config = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
      return config.plugins[LIMRUN].installation as string;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    fs.writeFileSync(path.join(marks, 'release'), '');

    const composed = await launch;
    await exited;
    assert.equal(output, 'updated');
    assert.notEqual(composed, older);
  },
);
