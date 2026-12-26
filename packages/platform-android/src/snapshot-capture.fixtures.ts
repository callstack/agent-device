import type { Server } from 'node:net';
import type {
  SnapshotClickabilityEvidence,
  SnapshotOcclusionContextEvidence,
} from '@agent-device/contracts/capture';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import {
  closeAndroidAdbRoute,
  createAndroidSnapshotCapture,
  withAndroidAdbProvider,
  type AndroidSnapshotCapture,
} from './mechanics.ts';
export { bindAndroidImeTestHost } from './ime-host.fixtures.ts';

export function makeAndroidSnapshotCapture(
  nodes: RawSnapshotNode[],
  options: {
    clickability?: Extract<SnapshotClickabilityEvidence, { provider: 'android-helper' }>;
    occlusionContext?: SnapshotOcclusionContextEvidence;
  } = {},
): AndroidSnapshotCapture {
  return createAndroidSnapshotCapture(
    {
      nodes,
      analysis: { rawNodeCount: nodes.length, maxDepth: 0 },
      androidSnapshot: { backend: 'android-helper' },
      quality: { state: 'healthy', backend: 'android-helper' },
    },
    {
      clickability: options.clickability ?? {
        kind: 'exact',
        provider: 'android-helper',
        clickableByNodeIndex: new Map(),
        longClickableByNodeIndex: new Map(),
      },
      ...(options.occlusionContext ? { occlusionContext: options.occlusionContext } : {}),
    },
  );
}

export async function withAndroidObservationHelper(
  device: DeviceInfo,
  focusedPackage: string,
  displays: 'stall' | (() => Record<string, string>) | undefined,
  check: (requests: string[], server: Server) => Promise<void>,
): Promise<void> {
  const { createPersistentSnapshotHelperProvider } =
    await import('./__tests__/snapshot-helper-session.fixtures.ts');
  const { ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT: snapshotHelperArtifact } =
    await import('./__tests__/test-utils/android-snapshot-helper.ts');
  const { captureAndroidUiHierarchy } = await import('./snapshot.ts');
  const requests: string[] = [];
  const servers: Server[] = [];
  const provider = createPersistentSnapshotHelperProvider({
    calls: [],
    spawnArgs: [],
    processes: [],
    servers,
    sessionRequests: requests,
    sessionCommands: ['focus', 'snapshot-immediate', ...(displays ? ['window-displays'] : [])],
    stalledCommands: displays === 'stall' ? ['window-displays '] : [],
    sessionCommand(command): Record<string, string> | undefined {
      if (command.startsWith('focus ')) return { windowType: '1', focusedPackage };
      if (command.startsWith('window-displays ') && typeof displays === 'function')
        return displays();
      return undefined;
    },
  });
  try {
    await withAndroidAdbProvider(
      { ...provider, snapshotHelperArtifact },
      { serial: device.id },
      async () => {
        await captureAndroidUiHierarchy(device, {
          helperSessionScope: 'daemon-session',
          idleWait: 'none',
        });
        await check(requests, servers[0]!);
      },
    );
  } finally {
    await closeAndroidAdbRoute(provider.route!);
  }
}
