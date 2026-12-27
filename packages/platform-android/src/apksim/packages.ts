import path from 'node:path';
import { isRecord } from '@agent-device/kernel/record';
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
import { apksimDirectoryStat, instanceRoot, parseApksimJson } from './control.ts';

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

async function manage(
  androidCli: string,
  instance: string,
  action: string,
  args: string[],
  signal: AbortSignal,
) {
  const result = await runCmd(
    androidCli,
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

export async function listPackages(androidCli: string, instance: string, signal: AbortSignal) {
  const json = await manage(androidCli, instance, 'list', ['--json'], signal);
  return parsePackageList(json);
}

export function parsePackageList(json: string) {
  const result = parseApksimJson(json);
  if (!Array.isArray(result)) throw new AppError('COMMAND_FAILED', 'Invalid apksim package list.');
  return result.map((item: unknown) => {
    if (!isRecord(item) || typeof item.packageName !== 'string') {
      throw new AppError('COMMAND_FAILED', 'Invalid apksim package.');
    }
    const id = item.packageName;
    return { id, name: typeof item.label === 'string' ? item.label : id };
  });
}

export async function installPackage(
  androidCli: string,
  instance: string,
  apk: string,
  name: string,
  signal: AbortSignal,
  replace = false,
): Promise<void> {
  if (
    replace &&
    (await listPackages(androidCli, instance, signal)).some((app) => app.id === name)
  ) {
    await manage(androidCli, instance, 'uninstall', [name], signal);
  }
  await manage(androidCli, instance, 'install', [apk], signal);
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

async function installDirectory(root: string, name: string) {
  const data = path.join(root, 'data');
  const app = path.join(data, 'app');
  const installs = [root, data, app].every(apksimDirectoryStat)
    ? (await readHostDirectory(app, { withFileTypes: true })).filter(
        (entry) => entry.isDirectory() && entry.name.startsWith(name + '-'),
      )
    : [];
  if (installs.length > 1)
    throw new AppError('AMBIGUOUS_MATCH', 'Multiple apksim installs for ' + name);
  if (!installs[0]) throw new AppError('APP_NOT_INSTALLED', 'No apksim install for ' + name);
  const dir = path.join(app, installs[0].name);
  const install = apksimDirectoryStat(dir);
  if (!install) throw new AppError('COMMAND_FAILED', 'Missing APKSim install.');
  const apk = hostFileLstatSync(path.join(dir, 'base.apk'));
  if (!apk.isFile() || apk.uid !== install.uid || apk.mode & 0o022)
    throw new AppError('COMMAND_FAILED', 'Invalid APKSim install path.');
  return dir;
}

export async function prepareInstalledPackage(
  androidCli: string,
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
    await installPackage(androidCli, instance, apk, name, signal, true);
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
  if (!apksimDirectoryStat(lib) || !apksimDirectoryStat(destination)) return;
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
