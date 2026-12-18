import { stagePluginTarball } from '../release-package-smoke.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { runCmdSync } from '@agent-device/host-kit/command';
import { packageManagerCommand, parseNpmPackOutput } from '../size-report-package.mjs';

const repo = path.resolve(import.meta.dirname, '../..');

export function preparePlatformPackage(platform, scratch, env, timeoutMs = 120_000) {
  const run = (tool, args, cwd) => {
    const [command, ...prefix] = packageManagerCommand(tool);
    return runCmdSync(command, [...prefix, ...args], { cwd, env, timeoutMs }).stdout;
  };
  const packed = parseNpmPackOutput(
    run('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', scratch], repo),
  );
  const directory = path.join(repo, 'packages', `platform-${platform}`);
  const tarball = path.join(scratch, `${platform}.tgz`);
  stagePluginTarball(directory, tarball, () => run('pnpm', ['pack', '--out', tarball], directory));
  fs.writeFileSync(path.join(scratch, 'package.json'), '{"private":true}');
  run(
    'npm',
    ['install', '--ignore-scripts', '--no-audit', '--no-fund', path.join(scratch, packed.filename)],
    scratch,
  );
  return packed.files;
}
