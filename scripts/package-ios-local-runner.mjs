import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { portableXctestrunXml, requireSafeRelativePath } from './ios-local-runner-xctestrun.mjs';
import { isReleaseVersion } from './release-version.mjs';
import { runnerReleaseAssetStem } from '../packages/apple-runner/src/runner-release-asset.ts';
import { computeRunnerSourceFingerprint } from '../packages/apple-runner/src/runner-source.ts';

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function plist(file) {
  return JSON.parse(
    execFileSync('plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' }),
  );
}

function requireArm64Bundle(bundle) {
  const info = plist(path.join(bundle, 'Info.plist'));
  if (info.DTPlatformName !== 'iphonesimulator') {
    throw new Error(`Expected an iOS simulator bundle: ${bundle}`);
  }
  const executable = requireSafeRelativePath(info.CFBundleExecutable);
  if (executable !== path.basename(executable)) throw new Error(`Invalid executable: ${bundle}`);
  execFileSync('xcrun', ['lipo', path.join(bundle, executable), '-verify_arch', 'arm64'], {
    stdio: 'inherit',
  });
}

function includeProductEntry(source) {
  const name = path.basename(source);
  if (
    /\.dSYM$|\.log$|\.xcactivitylog$|\.xcresult$|\.noindex$|\.mobileprovision$|^embedded\.provisionprofile$|^AgentDeviceRunner\.env\./.test(
      name,
    )
  ) {
    return false;
  }
  const stat = fs.lstatSync(source);
  if (!stat.isDirectory() && !stat.isFile()) {
    throw new Error(`Unexpected filesystem entry in runner product: ${source}`);
  }
  return true;
}

function resolveReleaseSourceFingerprint(builtSourceFingerprint) {
  if (builtSourceFingerprint !== computeRunnerSourceFingerprint(process.cwd())) {
    throw new Error('Apple runner sources changed after the build was certified');
  }
  if (!fs.existsSync('dist/apple/runner/AgentDeviceRunner/AgentDeviceRunner.xcodeproj')) {
    throw new Error('Local runner requires the packaged Apple sources');
  }
  return computeRunnerSourceFingerprint(process.cwd(), 'packaged');
}

function readCertifiedBuild(derived, sourceXctestrun) {
  const products = path.join(derived, 'Build', 'Products');
  const realProducts = path.join(fs.realpathSync(derived), 'Build', 'Products');
  const xctestrun = requireSafeRelativePath(path.basename(sourceXctestrun));
  // The build script writes this after checking the build log and certifying the on-disk products.
  const build = JSON.parse(
    fs.readFileSync(path.join(derived, '.agent-device-runner-cache.json'), 'utf8'),
  );
  const { artifacts, xcodeVersion, xcodeBuildVersion, sdkName, sdkVersion, sdkBuildVersion } =
    build;
  if (
    sdkName !== 'iphonesimulator' ||
    ![xcodeVersion, xcodeBuildVersion, sdkVersion, sdkBuildVersion].every(
      (value) => typeof value === 'string' && value.trim(),
    ) ||
    path.dirname(sourceXctestrun) !== products ||
    fs.realpathSync(products) !== realProducts ||
    !xctestrun.endsWith('.xctestrun') ||
    xctestrun.startsWith('AgentDeviceRunner.env.') ||
    !fs.lstatSync(sourceXctestrun).isFile() ||
    artifacts?.xctestrunPath !== sourceXctestrun ||
    artifacts.xctestrunDigest !== sha256(sourceXctestrun)
  ) {
    throw new Error('Local runner requires a certified iOS simulator build');
  }
  return { build, products, realProducts, xctestrun };
}

function resolveAppPaths(productPaths, products) {
  const appPaths = new Set();
  for (const product of productPaths) {
    const relative = requireSafeRelativePath(path.relative(products, product));
    const parts = relative.split('/');
    const appIndex = parts.findIndex((part) => part.endsWith('.app'));
    if (appIndex < 0) throw new Error(`Expected an app product: ${relative}`);
    appPaths.add(parts.slice(0, appIndex + 1).join('/'));
  }
  if (!appPaths.size) throw new Error('No iOS simulator app products');
  return appPaths;
}

function stageProducts(stage, { products, realProducts, appPaths, productPaths }) {
  for (const app of appPaths) {
    const source = path.join(products, app);
    if (fs.realpathSync(source) !== path.join(realProducts, app)) {
      throw new Error(`Symlink in runner product path: ${app}`);
    }
    const destination = path.join(stage, app);
    fs.cpSync(source, destination, { recursive: true, filter: includeProductEntry });
    requireArm64Bundle(destination);
  }
  for (const product of productPaths) {
    const staged = path.join(stage, path.relative(products, product));
    fs.accessSync(staged);
    if (staged.endsWith('.xctest')) requireArm64Bundle(staged);
  }
}

function writeRelease({ version, outputDir, stage, xctestrun, appPaths, manifestFields }) {
  const stem = runnerReleaseAssetStem(version, manifestFields);
  if (!stem) throw new Error(`No local runner asset for Xcode ${manifestFields.xcodeVersion}`);
  const archivePath = path.resolve(outputDir, `${stem}.tar.gz`);
  const manifestPath = path.resolve(outputDir, `${stem}.manifest.json`);
  fs.mkdirSync(outputDir, { recursive: true });
  execFileSync('tar', ['-czf', archivePath, '-C', stage, xctestrun, ...appPaths], {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
    stdio: 'inherit',
  });
  const manifest = { version, sha256: sha256(archivePath), ...manifestFields, xctestrun };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      `archive_path=${archivePath}\nmanifest_path=${manifestPath}\n`,
    );
  }
}

function packageLocalRunner(version, derivedPath, xctestrunPath, outputDir) {
  const sourceXctestrun = path.resolve(xctestrunPath);
  const { build, products, realProducts, xctestrun } = readCertifiedBuild(
    path.resolve(derivedPath),
    sourceXctestrun,
  );
  const portableXml = portableXctestrunXml(
    // A coverage-enabled build lists every source file, so the XML can outgrow the default buffer.
    execFileSync('plutil', ['-convert', 'xml1', '-o', '-', sourceXctestrun], {
      encoding: 'utf8',
      maxBuffer: Infinity,
    }),
  );
  const runnerSourceFingerprint = resolveReleaseSourceFingerprint(build.runnerSourceFingerprint);
  const { productPaths } = build.artifacts;
  const appPaths = resolveAppPaths(productPaths, products);

  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-device-ios-local-runner-'));
  try {
    fs.writeFileSync(path.join(stage, xctestrun), portableXml);
    stageProducts(stage, { products, realProducts, appPaths, productPaths });
    writeRelease({
      version,
      outputDir,
      stage,
      xctestrun,
      appPaths,
      manifestFields: {
        xcodeVersion: build.xcodeVersion,
        xcodeBuildVersion: build.xcodeBuildVersion,
        sdkName: build.sdkName,
        architecture: 'arm64',
        sdkVersion: build.sdkVersion,
        sdkBuildVersion: build.sdkBuildVersion,
        runnerSourceFingerprint,
      },
    });
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

const [version, derivedPath, xctestrunPath, outputDir] = process.argv.slice(2);
if (!version || !derivedPath || !xctestrunPath || !outputDir) {
  throw new Error(
    'Usage: package-ios-local-runner.mjs <version> <derived> <xctestrun> <output-dir>',
  );
}
if (isReleaseVersion(version)) packageLocalRunner(version, derivedPath, xctestrunPath, outputDir);
