import path from 'node:path';
import type { DaemonInstallSource } from '@agent-device/kernel/contracts';
import { parseApplePlist } from './plist-value.ts';
import { readIosBundleInfo } from './bundle-info.ts';
import { AppError } from '@agent-device/kernel/errors';
import {
  archiveTypeFromPath,
  extractArchiveSafely,
  ArchiveBudget,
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
  readHostBinaryFile,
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

/** Read the local artifact after install without requiring Apple tools on the daemon host. */
export async function readIosInstallBundleId(appPath: string, signal?: AbortSignal) {
  const stat = hostFileLstatSync(appPath);
  if (!stat.isFile() && !(stat.isDirectory() && appPath.toLowerCase().endsWith('.app'))) return;
  const artifact = await withInstallArtifactArchiveScope(() =>
    prepareIosInstallArtifactInScope(
      { kind: 'path', path: appPath },
      { environment: {}, signal },
      async (bundle) => {
        const file = path.join(bundle, 'Info.plist');
        const info = hostFileLstatSync(file);
        if (!info.isFile() || info.size > 16 * 1024 * 1024) return {};
        const id = parseApplePlist(await readHostBinaryFile(file, { signal }))?.CFBundleIdentifier;
        return typeof id === 'string' && /^[A-Za-z0-9.-]+$/.test(id) ? { bundleId: id } : {};
      },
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
  options: InstallIosArtifactOptions,
  readBundleInfo = readIosBundleInfo,
): Promise<PreparedIosInstallArtifact> {
  const materialized = await materializeInstallablePath({
    source,
    isInstallablePath: (candidatePath, stat) =>
      (stat.isDirectory() && candidatePath.toLowerCase().endsWith('.app')) ||
      (stat.isFile() && candidatePath.toLowerCase().endsWith('.ipa')),
    installableLabel: 'iOS installable (.app or .ipa)',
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
    const bundleInfo = await readBundleInfo(resolvedInstallable.installPath, options.signal);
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
  options?: InstallIosArtifactOptions,
): Promise<{ installPath: string; cleanup: () => Promise<void> }> {
  if (!appPath.toLowerCase().endsWith('.ipa')) {
    return { installPath: appPath, cleanup: async () => {} };
  }

  return await resolveIosIpaInstallablePath(appPath, options);
}

async function resolveIosIpaInstallablePath(
  appPath: string,
  options?: InstallIosArtifactOptions,
): Promise<{ installPath: string; cleanup: () => Promise<void> }> {
  const tempDir = await makeHostTemporaryDirectory('agent-device-ios-ipa-');
  const cleanup = async () => {
    await removeHostPath(tempDir);
  };
  try {
    const outputRoot = path.join(tempDir, 'extracted');
    const depth = installArtifactArchiveDepth() + 1;
    const budget = installArtifactArchiveBudget() as ArchiveBudget;
    await extractArchiveSafely({
      archivePath: appPath,
      outputRoot,
      type: 'zip',
      budget,
      depth,
      signal: options?.signal,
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

    await ensureIosPayloadBundleDetails(appBundles, options?.signal);
    const hint = options?.appIdentifierHint?.trim();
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

async function ensureIosPayloadBundleDetails(
  bundles: IosPayloadAppBundle[],
  signal?: AbortSignal,
): Promise<void> {
  await Promise.all(
    bundles.map(async (bundle) => {
      if (bundle.bundleId && bundle.appName) return;
      const bundleInfo = await readIosBundleInfo(bundle.installPath, signal);
      bundle.bundleId = bundle.bundleId ?? bundleInfo.bundleId;
      bundle.appName = bundle.appName ?? bundleInfo.appName;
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
