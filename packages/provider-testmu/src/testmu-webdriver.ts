import type { PluginRuntimeSetup, ProviderPluginHost } from 'agent-device/plugins';
import type { ProviderDeviceType } from '@agent-device/contracts/remote';
import {
  buildCloudWebDriverBaseCapabilities,
  createCloudWebDriverRuntime,
  type CloudWebDriverRuntimeOptions,
  readFlag,
  requireFlag,
  requireRequest,
  requireRequestPlatform,
} from '@agent-device/provider-webdriver/plugin';
import { TESTMU_PROFILE_FIELDS } from './profile-fields.ts';
import { requireTestMuCredentials } from './providers.ts';
import {
  buildTestMuCapabilities,
  createTestMuUploadApp,
  listTestMuCloudArtifacts,
  resolveTestMuAppReference,
} from './testmu.ts';
import {
  buildTestMuDeviceFeatureCapabilities,
  readTestMuDeviceFeatureFields,
  readTestMuDeviceType,
} from './testmu-device-features.ts';

const TESTMU_WEBDRIVER_ENDPOINT = 'https://mobile-hub.lambdatest.com/wd/hub/';
const TESTMU_CAPABILITY_OVERRIDES = {
  install: {
    support: 'partial',
    note: 'Local app artifacts are uploaded to TestMu AI as real- or virtual-device apps (lt://), then installed with Appium.',
  },
  portReverse: {
    support: 'unsupported',
    note: 'Use the TestMu AI tunnel for network access to local hosts; agent-device port reverse is not available.',
  },
  artifacts: {
    support: 'supported',
    note: 'TestMu AI session details expose provider-hosted video, Appium logs, device logs, network logs, and dashboard links.',
  },
} as const;

export async function setupTestMu(host: ProviderPluginHost): Promise<PluginRuntimeSetup> {
  const runtime = await createCloudWebDriverRuntime(createTestMuWebDriver(host));
  return { runtime, platformModule: runtime.platformRuntimeModule };
}

function createTestMuWebDriver(host: ProviderPluginHost): CloudWebDriverRuntimeOptions {
  const env = host.env;
  async function listTestMuArtifactsFromEnv(
    provider: string,
    providerSessionId: string | undefined,
    env: ProviderPluginHost['env'],
  ) {
    return await listTestMuCloudArtifacts(provider, providerSessionId, {
      clientVersion: host.clientVersion,
      env,
      ...requireTestMuCredentials(env, 'TestMu AI artifact lookup'),
      endpoint: env.TESTMU_API_ENDPOINT,
    });
  }
  return {
    clientVersion: host.clientVersion,
    env,
    diagnostics: host.diagnostics,
    provider: 'testmu',
    profileFields: TESTMU_PROFILE_FIELDS,
    platform: 'android',
    deviceName: 'TestMu AI device',
    endpoint: env.TESTMU_WEBDRIVER_ENDPOINT ?? TESTMU_WEBDRIVER_ENDPOINT,
    capabilityOverrides: TESTMU_CAPABILITY_OVERRIDES,
    listArtifacts: async ({ provider, providerSessionId }) =>
      await listTestMuArtifactsFromEnv(provider, providerSessionId, env),
    prepareSession: async ({ req, lease, base }) => {
      const request = requireRequest(req, 'TestMu AI');
      const deviceType = readTestMuDeviceType(request.flags);
      const uploadEndpoint = testMuAppUploadEndpoint(env, deviceType);
      const credentials = requireTestMuCredentials(env, 'TestMu AI');
      const platform = requireRequestPlatform(request, 'TestMu AI');
      const deviceName = requireFlag(request, 'device', 'TestMu AI requires --device <name>.');
      const osVersion = requireFlag(
        request,
        'providerOsVersion',
        'TestMu AI requires --provider-os-version <version>.',
      );
      const upload = {
        clientVersion: host.clientVersion,
        env,
        ...credentials,
        deviceType,
        endpoint: uploadEndpoint,
      };
      const app = await resolveTestMuAppReference(
        requireFlag(
          request,
          'providerApp',
          'TestMu AI requires --provider-app <lt://app-id, URL, or local path>.',
        ),
        { ...upload, cwd: request.cwd, signal: request.signal },
      );
      return {
        ...base,
        platform,
        deviceName,
        auth: credentials,
        uploadApp: createTestMuUploadApp(upload),
        webdriverCapabilities: buildTestMuCapabilities({
          platform,
          deviceType,
          deviceName,
          osVersion,
          app,
          projectName: readFlag(request, 'providerProject'),
          buildName: readFlag(request, 'providerBuild') ?? lease.runId,
          sessionName: readFlag(request, 'providerSessionName') ?? lease.leaseId,
          deviceFeatures: buildTestMuDeviceFeatureCapabilities(
            readTestMuDeviceFeatureFields(request.flags),
          ),
          configured: buildCloudWebDriverBaseCapabilities(platform, deviceName),
        }),
      };
    },
  };
}
/** Each pool has its own upload API, so each has its own override. */
function testMuAppUploadEndpoint(
  env: ProviderPluginHost['env'],
  deviceType: ProviderDeviceType,
): string | undefined {
  return deviceType === 'real'
    ? env.TESTMU_REAL_DEVICE_APP_UPLOAD_ENDPOINT
    : env.TESTMU_APP_UPLOAD_ENDPOINT;
}
