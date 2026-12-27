import fs from 'node:fs';
import path from 'node:path';

// A standalone smoke builds its fixture. Release smokes install the tarball going to npm.
export function stagePluginTarball(directory, destination, pack) {
  const prepared = process.env.RELEASE_WORKSPACE_PACKAGES;
  if (!prepared) return pack();
  const { name, version } = JSON.parse(
    fs.readFileSync(path.join(directory, 'package.json'), 'utf8'),
  );
  fs.copyFileSync(path.join(prepared, tarballName(name, version)), destination);
}

export function tarballName(name, version) {
  return `${name.replace('@', '').replace('/', '-')}-${version}.tgz`;
}
