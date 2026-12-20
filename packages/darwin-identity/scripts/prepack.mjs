// prepack is this private package's pack gate: it compiles the addon fresh and proves the
// artifact exists, so a tarball can never ship without the binary. Ordinary builds stay
// portable — only the pack requires the macOS host the Darwin addon needs.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const pkgRoot = path.resolve(import.meta.dirname, '..');
const artifact = path.join(pkgRoot, 'native', 'darwin-process-identity.node');

if (process.platform !== 'darwin') {
  console.error(
    'darwin-process-identity: prepack requires macOS; the addon is a Darwin N-API bundle',
  );
  process.exit(1);
}
// A fresh compile: a stale artifact must never satisfy the gate.
fs.rmSync(artifact, { force: true });
execFileSync('pnpm', ['build'], { cwd: pkgRoot, stdio: 'inherit' });
if (!fs.existsSync(artifact)) {
  console.error(`darwin-process-identity: prepack found no addon at ${artifact}`);
  process.exit(1);
}
