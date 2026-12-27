import path from 'node:path';
import Limrun from '@limrun/api';
import type { MachineBuild, MachineBuildRequest } from 'agent-device/plugins';
import { awaitWithSignal } from '@agent-device/kernel/await-with-signal';
import { AppError } from '@agent-device/kernel/errors';
import { BUILD, compileProject, type XcodeClient } from './build-compile.ts';
import { machineInput } from './build-input.ts';
import { LIMRUN_INSTANCE_CLIENT_LOGGING, LIMRUN_ORG_CLIENT_LOGGING } from './client-options.ts';

const ARCHIVE = '.agent-device-app.tar.gz';

/**
 * Packs the app that the build left in Xcode's products folder. The SDK packs one only for an asset
 * upload, which needs an account key. Test runners do not count. Exit code 3 means that no single
 * app matches.
 */
export const PACK_APP = `
apps=$(find "$(cd "$HOME" && pwd -P)" "$(pwd -P)" -name node_modules -prune -o -type d -path "*/Build/Products/$APP_CONFIGURATION-iphonesimulator/*.app" -prune -print 2>/dev/null | grep -v -e '-Runner\\.app$' | sort -u)
named=$(printf '%s\\n' "$apps" | grep -F "/$APP_NAME.app" | head -n 1)
[ -n "$named" ] && apps=$named
[ -d "$apps" ] || exit 3
COPYFILE_DISABLE=1 tar -czf "${ARCHIVE}" -C "$(dirname "$apps")" "$(basename "$apps")"
`.trim();

async function pullApp(
  xcode: XcodeClient,
  { outDir }: MachineBuildRequest,
  app: { name: string; configuration: string },
) {
  const { name, configuration } = app;
  const packed = await xcode.run(PACK_APP, {
    env: [`APP_NAME=${name}`, `APP_CONFIGURATION=${configuration}`],
    timeoutSeconds: 300,
  });
  if (packed.exitCode === 3)
    throw new AppError(
      'COMMAND_FAILED',
      'The build passed, but it did not produce exactly one simulator app. Name its scheme with --scheme.',
      BUILD.app,
    );
  if (packed.exitCode !== 0) throw new Error('Could not pack the app.');
  const artifactPath = path.join(outDir, 'app.tar.gz');
  await xcode.pullFile(ARCHIVE, artifactPath);
  return artifactPath;
}

export async function prepareLimrunBuild(request: MachineBuildRequest): Promise<MachineBuild> {
  const { expoAppDir, reactNative, configuration, ...project } = await machineInput(request);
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
      options: expoAppDir ? { reactNative: { expoAppDir } } : undefined,
    });
    stage?.('downloading');
    try {
      const name = project.scheme ?? '';
      const artifactPath = await awaitWithSignal(
        pullApp(xcode, request, { name, configuration }),
        signal,
      );
      log('App downloaded.');
      if (reactNative && configuration === 'Debug')
        log('This is a debug React Native app. Keep Metro running so that it can load.');
      return { artifactPath };
    } catch (error) {
      if (error instanceof AppError) throw error;
      // The SDK's text can repeat the machine's answer, so it stays out of the message.
      const message = 'Could not download the app from the build machine.';
      throw new AppError('COMMAND_FAILED', message, BUILD.download);
    } finally {
      stage?.();
    }
  };
}
