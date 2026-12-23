import path from 'node:path';
import Limrun from '@limrun/api';
import type { BuildContext, BuildRequest } from 'agent-device/plugins';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { sleep } from '@agent-device/host-kit/retry';
import {
  fromLimrunOrgApi,
  isLimrunApiNotFound,
  LIMRUN_INSTANCE_CLIENT_LOGGING,
  LIMRUN_ORG_CLIENT_LOGGING,
  LIMRUN_SINGLE_ATTEMPT,
} from './client-options.ts';
import { downloadLimrunFile } from './download-file.ts';
import { safeInstanceErrorText } from './error-text.ts';

const BUILD = {
  // Specify a scheme and run the iOS build from the Git root.
  options: { reason: 'limrun_build_unsupported' },
  // The Xcode instance stopped before it became ready.
  stopped: { reason: 'limrun_build_stopped' },
  // The Xcode workspace could not sync or compile the project.
  compile: { reason: 'limrun_build_failed' },
  // The build account needs permission to upload and download the app.
  asset: { reason: 'limrun_build_asset_unavailable' },
} as const satisfies ReasonTable<'limrun'>;

type Instance = Awaited<ReturnType<Limrun['xcodeInstances']['get']>>;

async function terminate(api: Limrun, id: string, context: BuildContext) {
  const signal = AbortSignal.timeout(2500);
  try {
    await api.xcodeInstances.delete(id, { signal });
    while ((await api.xcodeInstances.get(id, { signal })).status.state !== 'terminated') {
      await sleep(200, signal);
      signal.throwIfAborted();
    }
  } catch (error) {
    if (!isLimrunApiNotFound(error)) {
      context.log(`Warning: Limrun may still store the source on ${id}.`);
      return;
    }
  }
  context.ended();
}

async function compile(
  api: Limrun,
  instance: Instance,
  request: BuildRequest,
  signal: AbortSignal,
  signedUploadUrl: string,
) {
  const secrets = [instance.status.token, signedUploadUrl];
  let tail = '';
  try {
    const xcode = await api.xcodeInstances.createClient({
      instance,
      ...LIMRUN_INSTANCE_CLIENT_LOGGING,
    });
    signal.throwIfAborted();
    await xcode.sync(request.sourceDir, {
      watch: false,
      install: false,
      include: () => true,
      rootName: 'source',
      basisCacheDir: path.join(request.outDir, 'sync'),
    });
    signal.throwIfAborted();
    const configuration =
      request.configuration === 'debug' ? 'Debug' : request.configuration && 'Release';
    const build = xcode.xcodebuild(
      { scheme: request.target, sdk: 'iphonesimulator', configuration },
      { upload: { signedUploadUrl } },
    );
    const append = (chunk: string) => {
      tail = (tail + chunk).slice(-4096);
    };
    build.stderr.on('data', append);
    build.stdout.on('data', append);
    const result = await build;
    if (result.status === 'SUCCEEDED' && result.exitCode === 0) return;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof Error) tail += ' ' + error.message;
  }
  throw new AppError(
    'COMMAND_FAILED',
    `Xcode build failed. ${safeInstanceErrorText(tail, secrets).slice(-450)}`,
    BUILD.compile,
  );
}

export async function runLimrunBuild(request: BuildRequest, context: BuildContext) {
  const { buildId, maxMinutes, target, configuration, outDir } = request;
  const apiKey = context.env.AGENT_DEVICE_BUILD_KEY;
  if (
    !apiKey ||
    request.platform !== 'ios' ||
    request.projectDir !== '.' ||
    !target?.trim() ||
    !Number.isSafeInteger(maxMinutes) ||
    maxMinutes < 1 ||
    (configuration !== undefined && configuration !== 'debug' && configuration !== 'release')
  )
    throw new AppError(
      'INVALID_ARGS',
      'Limrun requires an iOS scheme, a build account and a positive time limit. Run from the Git root.',
      BUILD.options,
    );

  const api = new Limrun({
    apiKey,
    baseURL: 'https://api.limrun.com',
    ...LIMRUN_SINGLE_ATTEMPT,
    ...LIMRUN_ORG_CLIENT_LOGGING,
  });
  const { signal } = context;
  signal.throwIfAborted();
  let instance = await fromLimrunOrgApi(
    api.xcodeInstances.create(
      {
        wait: false,
        reuseIfExists: false,
        metadata: { labels: { buildId } },
        spec: { hardTimeout: `${maxMinutes}m`, role: { permissions: [] } },
      },
      { signal },
    ),
  );
  const id = instance.metadata.id;
  let stopping: Promise<void> | undefined;
  const stop = () => (stopping ??= terminate(api, id, context));
  let assetId: string | undefined;
  let removing: Promise<void> | undefined;
  const cleanup = () => {
    if (assetId)
      removing ??= api.assets
        .delete(assetId, { timeout: 2000 })
        .catch(() => context.log(`Warning: Limrun may still store app ${assetId}.`));
    return Promise.all([stop(), removing]);
  };
  const cancel = () => {
    void cleanup();
  };
  try {
    context.started({ id });
    signal.addEventListener('abort', cancel, { once: true });
    while (instance.status.state !== 'ready') {
      if (['terminated', 'terminating'].includes(instance.status.state))
        throw new AppError(
          'COMMAND_FAILED',
          'Limrun stopped before Xcode was ready.',
          BUILD.stopped,
        );
      await sleep(1000, signal);
      signal.throwIfAborted();
      instance = await fromLimrunOrgApi(api.xcodeInstances.get(id, { signal }));
    }
    signal.throwIfAborted();
    const asset = await fromLimrunOrgApi(
      api.assets.getOrCreate(
        {
          name: `agent-device-${buildId}.tar.gz`,
          kind: 'App',
          platform: 'ios',
          ttl: `${maxMinutes + 15}m`,
        },
        { signal },
      ),
    );
    assetId = asset.id;
    if (!asset.signedUploadUrl || !asset.signedDownloadUrl)
      throw new AppError(
        'COMMAND_FAILED',
        'Limrun did not grant upload and download access.',
        BUILD.asset,
      );
    signal.throwIfAborted();
    await compile(api, instance, request, signal, asset.signedUploadUrl);
    await stop();
    const artifactPath = path.join(outDir, 'download');
    await downloadLimrunFile({
      url: asset.signedDownloadUrl,
      destinationPath: artifactPath,
      timeoutMs: 120000,
      signal,
    });
    return { artifactPath };
  } finally {
    signal.removeEventListener('abort', cancel);
    await cleanup();
  }
}
