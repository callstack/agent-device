import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { constants, existsSync } from 'node:fs';
import { access, readFile, stat } from 'node:fs/promises';
import {
  PACKAGED_BRIDGE_ARCHITECTURES,
  PACKAGED_BRIDGE_VERIFY_TIMEOUT_MS,
  readPackagedSnapshotBridge,
} from '../src/snapshot-source/prebuilt.ts';
import { SNAPSHOT_BRIDGE_MINIMUM_OS } from '../src/snapshot-source/compile-arguments.ts';
import { createSnapshotSourceDeadline } from '../src/snapshot-source/deadline.ts';

const [installedRoot] = process.argv.slice(2);
if (!installedRoot) throw new Error('Usage: verify-installed-snapshot-bridge <installed-root>');

const bridge = await readPackagedSnapshotBridge({
  host: {
    exists: existsSync,
    access: (filePath) => access(filePath, constants.X_OK),
    stat,
    readText: (filePath, options) => readFile(filePath, { ...options, encoding: 'utf8' }),
    readBinary: readFile,
  },
  projectRoot: installedRoot,
  deadline: createSnapshotSourceDeadline(PACKAGED_BRIDGE_VERIFY_TIMEOUT_MS, undefined),
});
const architectures = execFileSync('xcrun', ['lipo', '-archs', bridge.path], { encoding: 'utf8' });
assert.deepEqual(
  architectures.trim().split(/\s+/).sort(),
  [...PACKAGED_BRIDGE_ARCHITECTURES].sort(),
);
for (const architecture of PACKAGED_BRIDGE_ARCHITECTURES) {
  const build = execFileSync(
    'xcrun',
    ['vtool', '-arch', architecture, '-show-build', bridge.path],
    {
      encoding: 'utf8',
    },
  );
  assert.match(build, /^\s*platform\s+IOSSIMULATOR\s*$/m);
  assert.equal(build.match(/^\s*minos\s+(\S+)/m)?.[1], SNAPSHOT_BRIDGE_MINIMUM_OS);
}
execFileSync('codesign', ['--verify', '--strict', '--all-architectures', bridge.path], {
  stdio: 'inherit',
});
console.log(`Verified signed Simulator bridge ${bridge.binarySha256}.`);
