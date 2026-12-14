import path from 'node:path';
import { lstatIfPresent } from '@agent-device/host-kit/file';
import { randomUUID } from 'node:crypto';
import { extractArchiveSafely } from '@agent-device/host-kit/archive';
import { runCmd } from '@agent-device/host-kit/command';
import {
  copyHostFile,
  makeHostTemporaryDirectory,
  hostFileExists,
  hostFileLstatSync,
  readHostDirectory,
  removeHostPath,
  renameHostPath,
} from '@agent-device/host-kit/host-file';
import { readHostCpuArch } from '@agent-device/host-kit/process';
import { AppError } from '@agent-device/kernel/errors';
import { resolveAndroidArchivePackageName } from '../manifest.ts';
import { classifyAndroidAppTarget } from '../open-target.ts';
import { instanceRoot } from './control.ts';

export const apksimEnv = { ANDROID_CLI_APKSIM: '1' };

export async function stageApk(target: string, signal: AbortSignal) {
  if (!path.isAbsolute(target) && URL.canParse(target))
    throw new AppError('UNSUPPORTED_OPERATION', 'apksim requires a local APK.');
  const directory = await makeHostTemporaryDirectory('agent-apksim-');
  const apk = path.join(directory, 'base.apk');
  const dispose = async () => await removeHostPath(directory);
  try {
    signal.throwIfAborted();
    try {
      await copyHostFile(target, apk);
    } catch (error) {
      throw new AppError('INVALID_ARGS', 'APKSim requires a readable local APK.', undefined, error);
    }
    const name = await resolvePackage(apk, signal);
    return { target, apk, name, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

export async function resolvePackage(target: string, signal: AbortSignal): Promise<string> {
  if (!path.isAbsolute(target) && URL.canParse(target))
    throw new AppError(
      'UNSUPPORTED_OPERATION',
      'apksim requires a local APK or installed package.',
    );
  const name = target.toLowerCase().endsWith('.apk')
    ? await resolveAndroidArchivePackageName(target, signal)
    : target;
  if (!name || classifyAndroidAppTarget(name) !== 'package' || name.endsWith('.apk')) {
    throw new AppError(
      'INVALID_ARGS',
      'apksim requires a readable APK or an installed package name.',
    );
  }
  return name;
}

async function manage(instance: string, action: string, args: string[], signal: AbortSignal) {
  const result = await runCmd(
    'android',
    ['apksim', '--', action, '--instance', instance, ...args],
    {
      envOverrides: apksimEnv,
      signal,
      timeoutMs: 120000,
      maxBuffer: 4 * 1024 * 1024,
    },
  );
  return result.stdout;
}

export async function listPackages(instance: string, signal: AbortSignal) {
  const json = await manage(instance, 'list', ['--json'], signal);
  return parsePackageList(json);
}

export function parsePackageList(json: string) {
  let result: unknown;
  try {
    result = JSON.parse(json);
  } catch (error) {
    throw new AppError('COMMAND_FAILED', 'Invalid apksim package list.', undefined, error);
  }
  if (!Array.isArray(result)) throw new AppError('COMMAND_FAILED', 'Invalid apksim package list.');
  return result.map((item: unknown) => {
    if (
      !item ||
      typeof item !== 'object' ||
      !('packageName' in item) ||
      typeof item.packageName !== 'string'
    ) {
      throw new AppError('COMMAND_FAILED', 'Invalid apksim package.');
    }
    const id = item.packageName;
    return { id, name: 'label' in item && typeof item.label === 'string' ? item.label : id };
  });
}

export async function installPackage(
  instance: string,
  apk: string,
  name: string,
  signal: AbortSignal,
  replace = false,
): Promise<void> {
  if (replace && (await listPackages(instance, signal)).some((app) => app.id === name)) {
    await manage(instance, 'uninstall', [name], signal);
  }
  await manage(instance, 'install', [apk], signal);
  try {
    await prepareNativeLibraries(instanceRoot(instance), name, await readHostCpuArch(), signal);
  } catch (error) {
    throw new AppError(
      'COMMAND_FAILED',
      'APK installed but native library preparation failed.',
      { installed: true, packageName: name },
      error,
    );
  }
}

function checkInstallPath(root: string, dir: string) {
  const owner = hostFileLstatSync(root).uid;
  for (const entry of [
    root,
    path.join(root, 'data'),
    path.dirname(dir),
    dir,
    path.join(dir, 'base.apk'),
  ]) {
    const stat = hostFileLstatSync(entry);
    if (
      stat.uid !== owner ||
      stat.mode & 0o022 ||
      !(path.basename(entry) === 'base.apk' ? stat.isFile() : stat.isDirectory())
    ) {
      throw new AppError('COMMAND_FAILED', 'Invalid APKSim install path.');
    }
  }
}

async function installDirectory(root: string, name: string) {
  const app = path.join(root, 'data', 'app');
  if (await hostFileExists(app)) {
    const installs = (await readHostDirectory(app, { withFileTypes: true })).filter(
      (entry) => entry.isDirectory() && entry.name.startsWith(name + '-'),
    );
    if (installs.length > 1)
      throw new AppError('AMBIGUOUS_MATCH', 'Multiple apksim installs for ' + name);
    if (installs[0]) {
      const dir = path.join(app, installs[0].name);
      checkInstallPath(root, dir);
      return dir;
    }
  }
  throw new AppError('APP_NOT_INSTALLED', 'No apksim install for ' + name);
}

export async function prepareInstalledPackage(
  instance: string,
  name: string,
  signal: AbortSignal,
  fresh = false,
) {
  const root = instanceRoot(instance);
  if (!fresh) return await prepareNativeLibraries(root, name, await readHostCpuArch(), signal);
  // droidsim run <pkg> --fresh removes the installed package from the instance.
  // droidsim <apk> --fresh reinstalls from the APK, so preserve it before resetting.
  const dir = await installDirectory(root, name);
  const staging = await makeHostTemporaryDirectory('agent-apksim-');
  try {
    const apk = path.join(staging, 'base.apk');
    await copyHostFile(path.join(dir, 'base.apk'), apk);
    await installPackage(instance, apk, name, signal, true);
  } finally {
    await removeHostPath(staging);
  }
}

// With extractNativeLibs=false, SoLoader needs the host ABI's DSOs beside the installed base APK.
export async function prepareNativeLibraries(
  root: string,
  name: string,
  arch: string,
  signal: AbortSignal,
): Promise<void> {
  const dir = await installDirectory(root, name);
  const abi = arch === 'arm64' ? 'arm64-v8a' : arch === 'x86_64' ? arch : undefined;
  if (!abi) return;
  const lib = path.join(dir, 'lib');
  const destination = path.join(lib, arch);
  const owner = hostFileLstatSync(dir).uid;
  for (const value of [lib, destination]) {
    const stat = lstatIfPresent(value);
    if (!stat) return;
    if (!stat.isDirectory() || stat.uid !== owner || stat.mode & 0o022)
      throw new AppError('COMMAND_FAILED', 'Invalid apksim library directory.');
  }
  if ((await readHostDirectory(destination)).length) return;
  const staging = path.join(lib, '.apksim-' + randomUUID());
  const prefix = 'lib/' + abi + '/';
  await extractArchiveSafely({
    archivePath: path.join(dir, 'base.apk'),
    type: 'zip',
    outputRoot: staging,
    signal,
    selectZipEntry: (entry) =>
      entry.kind === 'file' &&
      entry.name.startsWith(prefix) &&
      /^[^/]+\.so$/.test(entry.name.slice(prefix.length)),
  });
  try {
    const extracted = path.join(staging, 'lib', abi);
    signal.throwIfAborted();
    if (await hostFileExists(extracted)) await renameHostPath(extracted, destination);
  } finally {
    await removeHostPath(staging);
  }
}
