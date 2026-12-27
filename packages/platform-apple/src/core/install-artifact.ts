import path from 'node:path';
import type { DaemonInstallSource } from '@agent-device/kernel/contracts';
import { readIosBundleInfo } from './bundle-info.ts';
import { AppError } from '@agent-device/kernel/errors';
import {
  archiveTypeFromPath,
  extractArchiveSafely,
  type ArchiveManifestEntry,
} from '@agent-device/host-kit/archive';

import {
  installArtifactArchiveBudget,
  installArtifactArchiveDepth,
  noteInstallArtifactArchiveDepth,
  withInstallArtifactArchiveScope,
} from '@agent-device/provision-kit/install-artifact-archive-context';
import { materializeInstallablePath } from '@agent-device/provision-kit/install-source';
import {
  hostFileLstatSync,
  makeHostTemporaryDirectory,
  readHostDirectory,
  removeHostPath,
} from '@agent-device/host-kit/host-file';

type InstallIosArtifactOptions = {
  appIdentifierHint?: string;
  signal?: AbortSignal;
  /** The epoch-ms cutoff the daemon derived for this transfer; see `materializeInstallablePath`. */
  materializationDeadlineMs?: number;
  /** The host environment whose proxy settings apply to a network download. */
  environment: NodeJS.ProcessEnv;
};

type ArtifactOptions = InstallIosArtifactOptions & { identityOnly?: boolean };

type IosPayloadAppBundle = {
  installPath: string;
  bundleName: string;
  bundleId?: string;
  appName?: string;
};

export type PreparedIosInstallArtifact = {
  archivePath?: string;
  installablePath: string;
  uploadPath?: string;
  bundleId?: string;
  appName?: string;
  cleanup: () => Promise<void>;
};

export async function prepareIosInstallArtifact(
  source: DaemonInstallSource,
  options: InstallIosArtifactOptions,
): Promise<PreparedIosInstallArtifact> {
  return await withInstallArtifactArchiveScope(
    async () => await prepareIosInstallArtifactInScope(source, options),
  );
}

function selectInfoPlist(entry: Readonly<ArchiveManifestEntry>) {
  return (
    entry.kind === 'file' &&
    (/\.app\/Info\.plist$/i.test(entry.name) ||
      (!/\.app\//i.test(entry.name) && archiveTypeFromPath(entry.name) !== undefined))
  );
}

/** Resolve a missing provider identity from the daemon's local install artifact. */
export async function readIosInstallBundleId(
  appPath: string,
  appIdentifierHint?: string,
  signal?: AbortSignal,
) {
  const artifact = await withInstallArtifactArchiveScope(() =>
    prepareIosInstallArtifactInScope(
      { kind: 'path', path: appPath },
      { environment: {}, signal, appIdentifierHint, identityOnly: true },
    ),
  );
  try {
    return artifact.bundleId;
  } finally {
    await artifact.cleanup();
  }
}

async function prepareIosInstallArtifactInScope(
  source: DaemonInstallSource,
  options: ArtifactOptions,
): Promise<PreparedIosInstallArtifact> {
  const materialized = await materializeInstallablePath({
    source,
    isInstallablePath: (candidatePath, stat) =>
      (stat.isDirectory() && candidatePath.toLowerCase().endsWith('.app')) ||
      (stat.isFile() && candidatePath.toLowerCase().endsWith('.ipa')),
    installableLabel: 'iOS installable (.app or .ipa)',
    selectZipEntry: options.identityOnly ? selectInfoPlist : undefined,
    signal: options.signal,
    ...(options.materializationDeadlineMs !== undefined
      ? { materializationDeadlineMs: options.materializationDeadlineMs }
      : {}),
    environment: options.environment,
  });

  let resolved: Awaited<ReturnType<typeof resolveIosInstallablePath>> | undefined;
  try {
    resolved = await resolveIosInstallablePath(materialized.installablePath, options);
    const resolvedInstallable = resolved;
    const bundleInfo = await installBundleInfo(resolvedInstallable.installPath, options);
    const archivePath =
      materialized.archivePath ??
      (materialized.installablePath.toLowerCase().endsWith('.ipa')
        ? materialized.installablePath
        : undefined);

    const uploadPath = iosUploadPath(materialized);
    return {
      archivePath,
      installablePath: resolvedInstallable.installPath,
      ...(uploadPath ? { uploadPath } : {}),
      bundleId: bundleInfo.bundleId,
      appName: bundleInfo.appName,
      cleanup: async () => {
        await resolvedInstallable.cleanup();
        await materialized.cleanup();
      },
    };
  } catch (error) {
    try {
      await resolved?.cleanup();
    } finally {
      await materialized.cleanup();
    }
    throw error;
  }
}

export { readIosBundleInfo } from './bundle-info.ts';

/**
 * The installable is an extracted `.app` directory, which no hosted upload API accepts. The file
 * that carries it is the `.ipa` it was unpacked from, or the zip the `.app` was extracted from
 * directly; an outer archive that merely wrapped either is never it.
 */
function iosUploadPath(materialized: {
  containingArchivePath?: string;
  installablePath: string;
}): string | undefined {
  if (materialized.installablePath.toLowerCase().endsWith('.ipa')) {
    return materialized.installablePath;
  }
  const { containingArchivePath } = materialized;
  return containingArchivePath && archiveTypeFromPath(containingArchivePath) === 'zip'
    ? containingArchivePath
    : undefined;
}

async function resolveIosInstallablePath(
  appPath: string,
  options: ArtifactOptions,
): Promise<{ installPath: string; cleanup: () => Promise<void> }> {
  if (!appPath.toLowerCase().endsWith('.ipa')) {
    return { installPath: appPath, cleanup: async () => {} };
  }

  return await resolveIosIpaInstallablePath(appPath, options);
}

async function resolveIosIpaInstallablePath(
  appPath: string,
  options: ArtifactOptions,
): Promise<{ installPath: string; cleanup: () => Promise<void> }> {
  const tempDir = await makeHostTemporaryDirectory('agent-device-ios-ipa-');
  const cleanup = async () => {
    await removeHostPath(tempDir);
  };
  try {
    const outputRoot = path.join(tempDir, 'extracted');
    const depth = installArtifactArchiveDepth() + 1;
    const budget = installArtifactArchiveBudget();
    await extractArchiveSafely({
      archivePath: appPath,
      outputRoot,
      type: 'zip',
      selectZipEntry: options.identityOnly ? selectInfoPlist : undefined,
      budget,
      depth,
      signal: options.signal,
    });
    noteInstallArtifactArchiveDepth(depth);
    const payloadDir = path.join(outputRoot, 'Payload');
    const payloadEntries = await readHostDirectory(payloadDir, { withFileTypes: true }).catch(
      () => {
        throw new AppError('INVALID_ARGS', 'Invalid IPA: missing Payload directory');
      },
    );
    const appBundles: IosPayloadAppBundle[] = payloadEntries
      .filter((entry) => entry.isDirectory() && entry.name.toLowerCase().endsWith('.app'))
      .map((entry) => ({
        installPath: path.join(payloadDir, entry.name),
        bundleName: entry.name.replace(/\.app$/i, ''),
      }));
    const appBundle = appBundles[0];
    if (appBundle !== undefined && appBundles.length === 1) {
      return { installPath: appBundle.installPath, cleanup };
    }
    if (appBundles.length === 0) {
      throw new AppError(
        'INVALID_ARGS',
        'Invalid IPA: expected at least one .app under Payload, found 0',
      );
    }

    await ensureIosPayloadBundleDetails(appBundles, options);
    const hint = options.appIdentifierHint?.trim();
    if (hint) {
      const resolved = resolveIosPayloadBundleByHint(appBundles, hint);
      if (resolved) return { installPath: resolved.installPath, cleanup };
      throw new AppError(
        'INVALID_ARGS',
        `Invalid IPA: found ${appBundles.length} .app bundles under Payload and none matched "${hint}". Available bundles: ${appBundles.map(formatIosPayloadBundleDetails).join(', ')}`,
      );
    }

    throw new AppError(
      'INVALID_ARGS',
      `Invalid IPA: found ${appBundles.length} .app bundles under Payload. Pass an app identifier or bundle name matching one of: ${appBundles.map(formatIosPayloadBundleDetails).join(', ')}`,
    );
  } catch (error) {
    await cleanup();
    throw error;
  }
}

async function installBundleInfo(appPath: string, options: ArtifactOptions) {
  if (options.identityOnly) {
    const plist = hostFileLstatSync(path.join(appPath, 'Info.plist'));
    if (!plist.isFile() || plist.size > 1024 * 1024)
      throw new AppError('INVALID_ARGS', 'Expected a regular Info.plist of at most 1 MiB.');
  }
  return await readIosBundleInfo(appPath, options.signal);
}

async function ensureIosPayloadBundleDetails(
  bundles: IosPayloadAppBundle[],
  options: ArtifactOptions,
): Promise<void> {
  await Promise.all(
    bundles.map(async (bundle) => {
      try {
        Object.assign(bundle, await installBundleInfo(bundle.installPath, options));
      } catch (error) {
        if (!options.identityOnly || options.signal?.aborted) throw error;
        // An unreadable sibling must not hide the app named by the caller.
      }
    }),
  );
}

function resolveIosPayloadBundleByHint(
  bundles: IosPayloadAppBundle[],
  hint: string,
): IosPayloadAppBundle | undefined {
  const hintLower = hint.toLowerCase();
  const directNameMatches = bundles.filter(
    (bundle) => bundle.bundleName.toLowerCase() === hintLower,
  );
  if (directNameMatches.length === 1) return directNameMatches[0];
  if (directNameMatches.length > 1) {
    throw new AppError(
      'INVALID_ARGS',
      `Invalid IPA: multiple app bundles matched "${hint}" by name. Use a bundle id hint instead.`,
    );
  }

  if (hint.includes('.')) {
    const bundleIdMatches = bundles.filter(
      (bundle) => bundle.bundleId?.toLowerCase() === hintLower,
    );
    if (bundleIdMatches.length === 1) return bundleIdMatches[0];
  }

  return undefined;
}

function formatIosPayloadBundleDetails(bundle: IosPayloadAppBundle): string {
  const identity = bundle.bundleId ?? bundle.appName;
  if (identity) return `${bundle.bundleName}.app (${identity})`;
  return `${bundle.bundleName}.app`;
}
