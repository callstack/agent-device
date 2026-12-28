import path from 'node:path';
import Limrun from '@limrun/api';
import type { MachineBuild, MachineBuildRequest } from 'agent-device/plugins';
import { AppError } from '@agent-device/kernel/errors';
import { BUILD, compileProject, type XcodeClient } from './build-compile.ts';
import { fromLockfile, machineInput } from './build-input.ts';
import { downloadLimrunFile } from './download-file.ts';
import { LIMRUN_INSTANCE_CLIENT_LOGGING, LIMRUN_ORG_CLIENT_LOGGING } from './client-options.ts';

const ARCHIVE = '.agent-device-app.tar.gz';
const MARKER = '.agent-device-build-start';
/** Marks the start of the compile. Only an app that changed after it is from this build. */
export const MARK_START = `touch ${MARKER}`;

/**
 * Packs the app that the build left in Xcode's products folder. The SDK packs one only for an asset
 * upload, which needs an account key. An app from the source and a test runner do not count. An app with
 * exactly the name of the scheme wins. Exit code 3 means that no single app matches.
 */
export const PACK_APP = `
apps=$(find "$(cd "$HOME" && pwd -P)" "$(pwd -P)" -name node_modules -prune -o -type d -path "*/Build/Products/$APP_CONFIGURATION-iphonesimulator/*.app" -prune -cnewer ${MARKER} -print 2>/dev/null | grep -v -e '-Runner\\.app$' | sort -u)
named=$(printf '%s\\n' "$apps" | while IFS= read -r app; do [ "\${app##*/}" = "$APP_NAME.app" ] && printf '%s\\n' "$app"; done)
[ -n "$named" ] && apps=$named
[ -d "$apps" ] || exit 3
COPYFILE_DISABLE=1 tar -czf "${ARCHIVE}" -C "$(dirname "$apps")" "$(basename "$apps")"
`.trim();

async function runOnMachine(
  xcode: XcodeClient,
  command: string,
  signal: AbortSignal,
  env: string[] = [],
) {
  signal.throwIfAborted();
  const job = xcode.run(command, { env, timeoutSeconds: 300 });
  const kill = () => void job.kill().catch(() => {});
  signal.addEventListener('abort', kill, { once: true });
  const { exitCode } = await job.finally(() => signal.removeEventListener('abort', kill));
  signal.throwIfAborted();
  return exitCode;
}

async function packApp(xcode: XcodeClient, env: string[], signal: AbortSignal) {
  const exitCode = await runOnMachine(xcode, PACK_APP, signal, env);
  if (exitCode === 0) return;
  const why =
    exitCode === 3
      ? 'it did not produce exactly one simulator app. Name its scheme with --scheme.'
      : 'the app could not be packed.';
  throw new AppError('COMMAND_FAILED', `The build passed, but ${why}`, BUILD.app);
}

export async function prepareLimrunBuild(request: MachineBuildRequest): Promise<MachineBuild> {
  const { expoAppDir, syncDir, reactNative, configuration, ...project } = await fromLockfile(
    request,
    await machineInput(request),
  );
  return async (machine, context) => {
    const { signal, log, stage } = context;
    const xcode = await compileProject({
      // Only the machine's own token is used, so the organization client gets no usable key.
      connect: () =>
        new Limrun({
          apiKey: 'unused',
          ...LIMRUN_ORG_CLIENT_LOGGING,
        }).xcodeInstances.createClient({ ...machine, ...LIMRUN_INSTANCE_CLIENT_LOGGING }),
      request,
      context,
      secrets: [machine.token],
      project: { ...project, configuration },
      syncDir,
      async beforeCompile(machineClient) {
        if ((await runOnMachine(machineClient, MARK_START, signal)) !== 0)
          throw new Error('Could not prepare the build machine.');
      },
      options: expoAppDir ? { reactNative: { expoAppDir } } : undefined,
    });
    stage?.('downloading');
    const app = [`APP_NAME=${project.scheme ?? ''}`, `APP_CONFIGURATION=${configuration}`];
    await packApp(xcode, app, signal);
    const artifactPath = path.join(request.outDir, 'app.tar.gz');
    await downloadLimrunFile({
      url: `${machine.apiUrl.replace(/\/$/, '')}/files?path=${encodeURIComponent(ARCHIVE)}`,
      instance: machine,
      destinationPath: artifactPath,
      timeoutMs: 600_000,
      signal,
    });
    log('App downloaded.');
    if (reactNative && configuration === 'Debug')
      log('This is a debug React Native app. Keep Metro running so that it can load.');
    return { artifactPath };
  };
}
