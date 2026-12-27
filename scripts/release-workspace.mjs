import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tarballName } from './release-package-smoke.mjs';
import readline from 'node:readline';

const root = process.cwd();
const [command, ...options] = process.argv.slice(2);
if (!['sync', 'companions', 'verify'].includes(command) || options.length > 0) {
  throw new Error('Usage: node scripts/release-workspace.mjs <sync|companions|verify>');
}
const packages = JSON.parse(
  execFileSync('pnpm', ['list', '--recursive', '--depth', '-1', '--json'], {
    cwd: root,
    encoding: 'utf8',
  }),
).map((project) => {
  const manifestPath = path.join(project.path, 'package.json');
  return {
    directory: project.path,
    manifestPath,
    manifest: JSON.parse(fs.readFileSync(manifestPath, 'utf8')),
  };
});
const rootPackage = packages.find((pkg) => pkg.directory === root);
if (!rootPackage) throw new Error('The release workspace must include its root package.');
const version = rootPackage.manifest.version;
const publicPackages = packages.filter((pkg) => pkg.manifest.private !== true);

if (command === 'sync') {
  syncVersions();
} else {
  for (const pkg of publicPackages) {
    if (pkg.manifest.version !== version) {
      throw new Error(
        `${pkg.manifest.name}@${pkg.manifest.version} must match agent-device@${version}. Run release-version.mjs stamp first.`,
      );
    }
  }
  checkInstallHints();
  const destination = path.join(root, '.tmp', 'release');
  const targets = publicPackages.filter((pkg) => command === 'verify' || pkg !== rootPackage);
  if (command === 'companions') {
    fs.mkdirSync(destination, { recursive: true });
    const archive = process.env.RELEASE_COMPANIONS_ZIP;
    if (archive) restoreCompanions(archive, targets, destination);
    else await packWorkspacePackages([...targets], destination);
  }
  for (const pkg of targets) verifyPackage(pkg, destination);
}

/**
 * Fails when a plugin install hint the core prints names a package this release would not publish.
 * Core's absence messages and help say `agent-device plugins add @agent-device/<name>` for every
 * family and provider moved out of it (#4866), so a hint whose package stays `"private": true`
 * ships a command that cannot resolve. `release-install-hints.ts` reads the hint catalogs from
 * source; this compares them with the manifests the pack step below turns into tarballs.
 */
function checkInstallHints() {
  const hints = execFileSync(
    process.execPath,
    ['--experimental-strip-types', path.join(root, 'scripts', 'release-install-hints.ts')],
    { cwd: root, encoding: 'utf8' },
  )
    .split('\n')
    .filter(Boolean);
  const publishedNames = new Set(publicPackages.map((pkg) => pkg.manifest.name));
  const unpublished = hints.filter((name) => !publishedNames.has(name));
  if (unpublished.length > 0) {
    throw new Error(
      `Install hints name ${unpublished.join(', ')}, which this release does not publish. Remove "private": true from those packages before cutting a release.`,
    );
  }
}

function syncVersions() {
  for (const pkg of publicPackages) {
    if (pkg.manifest.version === version) continue;
    pkg.manifest.version = version;
    fs.writeFileSync(pkg.manifestPath, `${JSON.stringify(pkg.manifest, null, 2)}\n`);
  }
}

/**
 * Each `prepack` builds only its own package, from sources and the root build that are already in
 * place, so packs run side by side. The bound keeps the builds within the release runner's cores.
 */
async function packWorkspacePackages(pending, destination) {
  const worker = async () => {
    for (let pkg = pending.shift(); pkg; pkg = pending.shift()) {
      const name = pkg.manifest.name;
      await runPrefixed(
        name,
        'pnpm',
        ['pack', '--out', path.join(destination, tarballName(name, version))],
        pkg.directory,
      );
    }
  };
  const concurrency = Math.min(3, os.availableParallelism());
  // A failed pack stops its worker only; the others finish their current pack before all failures
  // are reported together, so no build is still writing when this process exits.
  const results = await Promise.allSettled(Array.from({ length: concurrency }, worker));
  const failures = results.filter((result) => result.status === 'rejected');
  if (failures.length > 0) {
    throw new Error(failures.map((failure) => String(failure.reason?.message)).join('\n'), {
      cause: failures.map((failure) => failure.reason),
    });
  }
}

function restoreCompanions(archive, targets, destination) {
  const expected = targets.map((pkg) => tarballName(pkg.manifest.name, version)).sort();
  const entries = execFileSync('unzip', ['-Z1', archive], { encoding: 'utf8' })
    .trimEnd()
    .split('\n')
    .sort();
  if (entries.length !== expected.length || entries.some((entry, i) => entry !== expected[i])) {
    throw new Error('Main build does not match the release workspace.');
  }
  for (const name of expected) {
    const fd = fs.openSync(path.join(destination, name), 'wx');
    try {
      execFileSync('unzip', ['-p', archive, name], { stdio: ['ignore', fd, 'inherit'] });
    } finally {
      fs.closeSync(fd);
    }
  }
}

function verifyPackage(pkg, destination) {
  const tarball = path.join(destination, tarballName(pkg.manifest.name, version));
  const packed = JSON.parse(
    execFileSync('tar', ['-xOf', tarball, 'package/package.json'], { encoding: 'utf8' }),
  );
  checkPackedIdentity(packed, pkg.manifest.name);
  checkPublishedDependencies(packed);
}

/** Streams each output line as it arrives, labeled with the package, to the stream it came on. */
function runPrefixed(label, command, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const [source, sink] of [
      [child.stdout, process.stdout],
      [child.stderr, process.stderr],
    ]) {
      readline
        .createInterface({ input: source, crlfDelay: Infinity })
        .on('line', (line) => sink.write(`[${label}] ${line}\n`));
    }
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Packing ${label} failed (${signal ?? `exit ${code}`}).`));
    });
  });
}

function checkPublishedDependencies(packed) {
  const unpublishableNames = new Set(
    packages.filter((pkg) => pkg.manifest.private === true).map((pkg) => pkg.manifest.name),
  );
  // A provider plugin exports its factory as `./agent-device` and imports only types from
  // agent-device, so it must never carry the core as a runtime dependency. The root and `main`
  // loading fallbacks stay a loader convenience; a published plugin package names `./agent-device`.
  if (packed.exports && Object.hasOwn(packed.exports, './agent-device'))
    unpublishableNames.add(rootPackage.manifest.name);
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    checkDependencyField(field, packed[field] ?? {}, unpublishableNames);
  }
}

function checkDependencyField(field, dependencies, unpublishableNames) {
  for (const [name, specifier] of Object.entries(dependencies)) {
    if (
      unpublishableNames.has(name) ||
      /^(workspace:|file:|link:|portal:|catalog:|git\+file:|[./])/.test(specifier)
    ) {
      throw new Error(`${field}.${name} is not a publishable runtime dependency.`);
    }
  }
}

function checkPackedIdentity(packed, name) {
  if (packed.name !== name || packed.version !== version || packed.private === true) {
    throw new Error('Packed package identity differs from the synchronized public package.');
  }
}
