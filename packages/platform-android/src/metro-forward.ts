import type { OpenApplicationInput } from '@agent-device/contracts/application-lifecycle-runtime';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { isDeepLinkTarget } from '@agent-device/contracts/command';
import { randomUUID } from 'node:crypto';
import {
  createAndroidPortReverseManager,
  resolveAndroidAdbProvider,
  runAdbShell,
} from './adb-executor.ts';

export async function prepareAndroidMetro(
  device: DeviceInfo,
  input: OpenApplicationInput,
): Promise<OpenApplicationInput> {
  const request = input.metroForward;
  if (!request) return input;
  const adb = resolveAndroidAdbProvider(device);
  await request.start(async () => {
    const reverse = createAndroidPortReverseManager(adb);
    const endpoint = `tcp:${request.port}` as const;
    const ownerId = `metro:${randomUUID()}`;
    await reverse.ensure({ local: endpoint, remote: endpoint, ownerId }, { noRebind: true });
    return async () => {
      const current = (await reverse.list?.())?.find((mapping) => mapping.local === endpoint);
      if (current?.remote === endpoint && current.ownerId === ownerId)
        await reverse.removeAllOwned(ownerId);
    };
  });
  const app = input.appBundleId;
  if (
    !app ||
    isDeepLinkTarget(input.target ?? '') ||
    input.positionals.length !== 1 ||
    input.runtimeLaunchUrl ||
    input.execution.activity
  )
    return input;
  const result = await runAdbShell(adb.exec, ['dumpsys', 'package', app], {
    allowFailure: true,
    timeoutMs: 3000,
  });
  if (result.exitCode !== 0) return input;
  const schemes = new Set(
    [...result.stdout.matchAll(/Scheme: "(exp\+[a-z0-9+.-]+)"/gi)].map((match) => match[1]),
  );
  const [scheme] = schemes;
  if (!scheme || schemes.size !== 1) return input;
  const url = encodeURIComponent(`http://localhost:${request.port}`);
  return {
    ...input,
    runtimeHints: undefined,
    positionals: [app, `${scheme}://expo-development-client/?url=${url}&disableAutoLaunch=1`],
  };
}
