import path from 'node:path';
import Limrun from '@limrun/api';
import type { BuildContext, BuildRequest } from 'agent-device/plugins';
import {
  AppError,
  createRequestCanceledError,
  discloseDispatch,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import { isRecord } from '@agent-device/kernel/record';
import { sleep } from '@agent-device/host-kit/retry';
import {
  fromLimrunOrgApi,
  isLimrunApiNotFound,
  limrunOrgApiError,
  LIMRUN_INSTANCE_CLIENT_LOGGING,
  LIMRUN_ORG_CLIENT_LOGGING,
  LIMRUN_SINGLE_ATTEMPT,
} from './client-options.ts';
import { buildInput } from './build-input.ts';
import { downloadLimrunFile } from './download-file.ts';
import { createInstanceRecordScrubber, safeTerminationReason } from './error-text.ts';
import { limrunHeaderOptions } from './runtime-instance.ts';

const BUILD = {
  // Clear LIMRUN_CUSTOM_HEADERS so the SDK cannot override the selected build account.
  headers: { reason: 'limrun_build_custom_headers' },
  // Limrun returned no usable machine ID. Check the build ID before retrying.
  id: { reason: 'limrun_build_missing_id' },
  // The Xcode machine reached the hard time limit. Increase --max-build-minutes to retry.
  limit: { reason: 'limrun_build_time_limit' },
  // The machine stopped or the SDK stopped receiving build results.
  stopped: { reason: 'limrun_build_stopped' },
  // The Xcode workspace could not sync or compile the project.
  compile: { reason: 'limrun_build_failed' },
  // The build account needs permission to upload and download the app.
  asset: { reason: 'limrun_build_asset_unavailable' },
} as const satisfies ReasonTable<'limrun'>;

type Instance = Awaited<ReturnType<Limrun['xcodeInstances']['get']>>;

// Leave half a second of the CLI's cancellation grace for confirmation.
const CANCEL_MS = { recover: 2000, terminate: 7500 };

async function terminate(api: Limrun, id: string, context: BuildContext) {
  const deadline = new AbortController();
  const { signal } = deadline;
  const expire = () => deadline.abort();
  let timer = setTimeout(expire, context.signal.aborted ? CANCEL_MS.terminate : 30000);
  const shorten = () => {
    clearTimeout(timer);
    timer = setTimeout(expire, CANCEL_MS.terminate);
  };
  context.signal.addEventListener('abort', shorten, { once: true });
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
  } finally {
    clearTimeout(timer);
    context.signal.removeEventListener('abort', shorten);
  }
  context.ended();
}

function buildDiagnostics(secrets: (string | undefined)[]) {
  const errors = new Set<string>();
  let tail = '';
  let remaining = 4000;
  function collect(redacted: string) {
    const line = redacted
      .replaceAll('/Users/limrun/work/source/', '')
      .replaceAll('/Users/limrun/work/', '');
    if (!line) return;
    tail = (tail ? tail + '\n' + line : line).slice(-4000);
    if (remaining <= 0 || errors.size >= 20 || !/error:|^\s*\[x\]\s/i.test(line)) return;
    const message = line.trim();
    if (errors.has(message)) return;
    errors.add(message.slice(0, remaining));
    remaining -= message.length + 1;
  }

  // The SDK forwards SSE records. Join fragments through a newline, but preserve
  // record boundaries for Xcode output that never supplies line terminators.
  function stream() {
    const records: string[] = [];
    let length = 0;
    const scrubber = createInstanceRecordScrubber(secrets, collect);
    function flush() {
      for (const record of records) scrubber.push(record);
      records.length = length = 0;
    }
    function append(chunk: string) {
      const parts = chunk.split(/\r\n?|\n/);
      const last = parts.pop()!;
      for (const part of parts) {
        scrubber.push(records.join('') + part);
        scrubber.flush();
        records.length = length = 0;
      }
      if (!last) return;
      records.push(last);
      length += last.length;
      if (length >= 8192) flush();
    }
    return {
      append,
      flush() {
        flush();
        scrubber.flush();
      },
    };
  }
  const stdout = stream();
  const stderr = stream();
  return {
    stdout: stdout.append,
    stderr: stderr.append,
    failure() {
      stdout.flush();
      stderr.flush();
      const message = errors.size ? [...errors].join('\n') : tail;
      return new AppError('COMMAND_FAILED', `Xcode build failed. ${message}`, BUILD.compile);
    },
  };
}

function stopped(status: Instance['status'], minutes: number) {
  if (status.state !== 'terminated' && status.state !== 'terminating') return;
  if (status.terminationReason === 'HardTimeout')
    throw new AppError('COMMAND_FAILED', `The build hit the ${minutes}-minute limit.`, BUILD.limit);
  const hint =
    !status.terminationReason || status.terminationReason === 'Unknown'
      ? ` The ${minutes}-minute limit may have been reached.`
      : '';
  throw new AppError(
    'COMMAND_FAILED',
    `The machine stopped before the build finished.${hint}`,
    BUILD.stopped,
  );
}

async function compile(
  api: Limrun,
  instance: Instance,
  request: BuildRequest,
  context: BuildContext,
  signedUploadUrl: string,
  input: Awaited<ReturnType<typeof buildInput>>,
) {
  const { signal, log } = context;
  const secrets = [instance.status.token, signedUploadUrl, context.env.AGENT_DEVICE_BUILD_KEY];
  const diagnostics = buildDiagnostics(secrets);
  let interrupted: string | undefined;
  try {
    const xcode = await api.xcodeInstances.createClient({
      instance,
      ...LIMRUN_INSTANCE_CLIENT_LOGGING,
    });
    signal.throwIfAborted();
    context.stage?.('uploading');
    await xcode.sync(request.sourceDir, {
      watch: false,
      install: false,
      include: () => true,
      rootName: 'source',
      basisCacheDir: path.join(request.outDir, 'sync'),
    });
    signal.throwIfAborted();
    log('Source sent.');
    const { expoAppDir, ...project } = input;
    const configuration =
      request.configuration === 'debug' ? 'Debug' : request.configuration && 'Release';
    context.stage?.('compiling');
    log('Compiling app.');
    const build = xcode.xcodebuild(
      { scheme: request.target, sdk: 'iphonesimulator', configuration, ...project },
      { upload: { signedUploadUrl }, ...(expoAppDir && { reactNative: { expoAppDir } }) },
    );
    const kill = () => {
      void build.kill().catch(() => {});
    };
    signal.addEventListener('abort', kill, { once: true });
    try {
      build.stderr.on('data', diagnostics.stderr);
      build.stdout.on('data', diagnostics.stdout);
      const result = await build;
      if (result.incomplete || result.timedOut)
        interrupted = safeTerminationReason(
          result.incomplete?.message ?? 'The SDK timed out waiting for the build.',
          secrets,
        );
      else if (result.status === 'SUCCEEDED' && result.exitCode === 0) return;
    } finally {
      signal.removeEventListener('abort', kill);
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof Error) diagnostics.stderr('\n' + error.message);
  }
  signal.throwIfAborted();
  context.stage?.();
  const current: Pick<Instance, 'status'> | undefined = await api.xcodeInstances
    .get(instance.metadata.id, { signal, timeout: 2000 })
    .catch((error: unknown) =>
      isLimrunApiNotFound(error) ? { status: { state: 'terminated' as const } } : undefined,
    );
  if (interrupted && current?.status.terminationReason !== 'HardTimeout')
    throw new AppError('COMMAND_FAILED', interrupted, BUILD.stopped);
  if (current) stopped(current.status, request.maxMinutes);
  throw diagnostics.failure();
}

async function recoverCreate(api: Limrun, buildId: string, context: BuildContext) {
  context.stage?.();
  const signal = AbortSignal.timeout(CANCEL_MS.recover);
  const page = await api.xcodeInstances
    .list({ labelSelector: `buildId=${buildId}` }, { signal })
    .catch(() => undefined);
  const match = page?.items.find((item) => item.metadata.labels?.buildId === buildId);
  if (!match?.metadata.id?.trim()) return;
  const { id } = match.metadata;
  context.started({ id });
  await terminate(api, id, context);
}

function createFailure(error: unknown, key: string) {
  const failure = limrunOrgApiError(error);
  if (!(failure instanceof AppError)) return failure;
  const status = failure.details?.status;
  if (typeof status !== 'number' || ![400, 401, 402, 403, 404, 422, 429].includes(status))
    return failure;
  const message = isRecord(error) && isRecord(error.error) ? error.error.message : undefined;
  const reason =
    typeof message === 'string' ? safeTerminationReason(message, [key]) : failure.details?.reason;
  return new AppError(failure.code, `${failure.message} ${reason}`, {
    ...failure.details,
    dispatched: 'no',
  });
}

async function buildClient(apiKey: string) {
  const baseURL = 'https://api.limrun.com';
  const api = new Limrun({ apiKey, baseURL, ...LIMRUN_ORG_CLIENT_LOGGING });
  const options = await limrunHeaderOptions(api);
  if (options && options.defaultHeaders === undefined) {
    const probe = await api.buildRequest({ method: 'get', path: '/' }).catch(() => undefined);
    if (
      probe?.url === baseURL + '/' &&
      probe.req.headers.get('authorization') === `Bearer ${apiKey}`
    )
      return api;
  }
  throw new AppError(
    'INVALID_ARGS',
    'Cannot verify the build account. Unset LIMRUN_CUSTOM_HEADERS before building.',
    {
      ...BUILD.headers,
      dispatched: 'no',
    },
  );
}

export async function runLimrunBuild(request: BuildRequest, context: BuildContext) {
  const { buildId, maxMinutes, outDir } = request;
  const apiKey = context.env.AGENT_DEVICE_BUILD_KEY;
  if (!apiKey)
    throw new AppError('INVALID_ARGS', 'Select a build account.', {
      ...BUILD.asset,
      dispatched: 'no',
    });
  const input = await buildInput(request);
  const api = await buildClient(apiKey);
  const { signal } = context;
  if (signal.aborted) throw discloseDispatch(createRequestCanceledError(), 'no');
  context.stage?.('queued');
  context.log('Xcode machine requested.');
  let instance = await api.xcodeInstances
    .create(
      {
        wait: false,
        reuseIfExists: false,
        metadata: { labels: { buildId } },
        spec: { hardTimeout: `${maxMinutes}m`, role: { permissions: [] } },
      },
      { signal, ...LIMRUN_SINGLE_ATTEMPT },
    )
    .catch(async (error: unknown) => {
      const failure = createFailure(error, apiKey);
      if (!(failure instanceof AppError && failure.details?.dispatched === 'no'))
        await recoverCreate(api, buildId, context);
      throw failure;
    });
  const id = instance.metadata.id;
  if (!id?.trim()) {
    await recoverCreate(api, buildId, context);
    throw new AppError('COMMAND_FAILED', 'Limrun returned no machine ID.', BUILD.id);
  }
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
      stopped(instance.status, maxMinutes);
      await sleep(1000, signal);
      signal.throwIfAborted();
      instance = await fromLimrunOrgApi(api.xcodeInstances.get(id, { signal }));
    }
    signal.throwIfAborted();
    context.stage?.('preparing');
    context.log('Xcode machine ready.');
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
    await compile(api, instance, request, context, asset.signedUploadUrl, input);
    context.stage?.();
    await stop();
    signal.throwIfAborted();
    const artifactPath = path.join(outDir, 'app.tar.gz');
    context.stage?.('downloading');
    await downloadLimrunFile({
      url: asset.signedDownloadUrl,
      destinationPath: artifactPath,
      timeoutMs: 120000,
      signal,
    });
    context.log('App downloaded.');
    return { artifactPath };
  } finally {
    context.stage?.();
    signal.removeEventListener('abort', cancel);
    await cleanup();
  }
}
