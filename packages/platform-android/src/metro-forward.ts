import type { OpenApplicationInput } from '@agent-device/contracts/application-lifecycle-runtime';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { isDeepLinkTarget } from '@agent-device/contracts/command';
import { randomUUID } from 'node:crypto';
import {
  createAndroidPortReverseManager,
  resolveAndroidAdbProvider,
  runAdbShell,
} from './adb-executor.ts';

export async function forwardAndroidMetro(
  device: DeviceInfo,
  port: number,
): Promise<(transfer?: 'url') => Promise<void>> {
  const adb = resolveAndroidAdbProvider(device);
  const reverse = createAndroidPortReverseManager(adb);
  const endpoint = `tcp:${port}` as const;
  const ownerId = `metro:${randomUUID()}`;
  return reverse.acquire({ local: endpoint, remote: endpoint, ownerId });
}

export async function prepareAndroidMetro(
  device: DeviceInfo,
  input: OpenApplicationInput,
): Promise<OpenApplicationInput> {
  const app = input.appBundleId;
  const { metroHost, metroPort, bundleUrl } = input.runtimeHints?.values ?? {};
  const local = metroPort && !bundleUrl && (metroHost === 'localhost' || metroHost === '127.0.0.1');
  if (hasExplicitExpoUrl(input)) return { ...input, runtimeHints: undefined };
  if (
    !local ||
    !app ||
    isDeepLinkTarget(input.target ?? '') ||
    input.positionals.length !== 1 ||
    input.runtimeLaunchUrl ||
    input.execution.activity
  )
    return input;
  const adb = resolveAndroidAdbProvider(device);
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
  const url = encodeURIComponent(`http://${metroHost}:${metroPort}`);
  return {
    ...input,
    runtimeHints: undefined,
    positionals: [app, `${scheme}://expo-development-client/?url=${url}&disableAutoLaunch=1`],
  };
}

function hasExplicitExpoUrl(input: OpenApplicationInput): boolean {
  const explicit =
    input.positionals[1] ??
    (isDeepLinkTarget(input.target ?? '') ? input.target : input.runtimeLaunchUrl);
  return Boolean(
    explicit && /^[a-z][a-z0-9+.-]*:\/\/expo-development-client(?:[/?]|$)/i.test(explicit),
  );
}
