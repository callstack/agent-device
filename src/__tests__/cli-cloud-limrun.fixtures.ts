import fs from 'node:fs';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import {
  readCloudConnection,
  type ConnectionLocation,
} from '../cli/connection/cloud-connection-record.ts';
import { hostedProviderDaemonDir } from '../cli/connection/cloud-provider-attachment.ts';
import { limrunPluginCandidate } from './test-utils/limrun-plugin-store.ts';
import { cloudEnv, hostedDevice } from './cli-cloud-session.fixtures.ts';

/** The plugin candidates a hosted Limrun scenario installs, chosen by `TEST_HOSTED_LIMRUN`. */
export async function hostedLimrunStoreCandidates(env: NodeJS.ProcessEnv) {
  if (!env.TEST_HOSTED_LIMRUN) return [];
  const candidate = limrunPluginCandidate();
  if (env.TEST_HOSTED_LIMRUN === 'current') return [candidate];
  if (env.TEST_HOSTED_LIMRUN === 'alias') return [{ ...candidate, package: 'other-provider' }];
  return [
    {
      ...candidate,
      load: async () => {
        const plugin = (await import('@agent-device/limrun')).default();
        return {
          ...plugin,
          contributes: plugin.contributes.map((entry) => {
            if (entry.kind !== 'provider' || !entry.connection) return entry;
            const { acceptsHostedAttachment: _introduced, ...capabilities } =
              entry.connection.capabilities;
            return { ...entry, connection: { ...entry.connection, capabilities } };
          }),
        };
      },
    },
  ];
}

export const instance = 'https://instance.example';
export const scopedToken = 'fixture-instance-credential';
export const adb = 'wss://instance.example/adb';

export function limrunLease(platform: 'ios' | 'android') {
  return {
    ...hostedDevice,
    vendor: 'limrun',
    transport: 'limrun',
    platform,
    attach: {
      kind: 'limrun',
      platform,
      apiUrl: instance,
      token: scopedToken,
      ...(platform === 'android' ? { adbWebSocketUrl: adb } : {}),
    },
  };
}

export function writeHostedDaemonRegistration(
  location: ConnectionLocation,
  scope: { session: string; generation: string } | null = readCloudConnection(location)!,
): void {
  const record = readCloudConnection(location)!;
  const paths = resolveDaemonPaths(hostedProviderDaemonDir(location, record));
  fs.mkdirSync(paths.baseDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    paths.infoPath,
    JSON.stringify({
      ownership: 'detached',
      pid: 12345,
      processStartTime: 'fixture-start-time',
      hostedAttachment: scope && { session: scope.session, generation: scope.generation },
    }),
    { mode: 0o600 },
  );
}

export function limrunEnv(version?: 'current' | 'old' | 'alias') {
  return {
    ...cloudEnv(),
    AGENT_DEVICE_HOME: mkdtempForTestSync('hosted-limrun-home-'),
    TEST_HOSTED_LIMRUN: version,
    LIMRUN_API_KEY: 'fixture-ambient-account-key',
    LIMRUN_KEEP_ALIVE: '1',
    LIM_IOS_INSTANCE_TOKEN: 'fixture-ambient-ios',
    LIM_ANDROID_INSTANCE_TOKEN: 'fixture-ambient-android',
    AGENT_DEVICE_DAEMON_AUTH_TOKEN: 'fixture-unrelated-daemon-key',
  };
}

export const args = (platform: 'ios' | 'android') => [
  'connect',
  'cloud',
  '--platform',
  platform,
  '--json',
];
