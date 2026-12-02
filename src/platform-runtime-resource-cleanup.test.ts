import { afterEach, expect, test, vi } from 'vitest';

vi.mock('@agent-device/host-kit/command', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/host-kit/command')>();
  return { ...actual, runCmd: vi.fn() };
});

const { startPublicNetworkProxy } = vi.hoisted(() => ({ startPublicNetworkProxy: vi.fn() }));
vi.mock('../packages/platform-web/src/public-network-proxy.ts', () => ({
  startPublicNetworkProxy,
}));

import { runCmd } from '@agent-device/host-kit/command';
import {
  webSessionBackendKey,
  webSessionDevice,
  type DeviceInfo,
} from '@agent-device/kernel/device';
import { createAgentBrowserWebProvider } from '@agent-device/platform-web';
import {
  ANDROID_EMULATOR,
  WEB_DESKTOP_DEVICE,
  bindTestCommandHost,
  createLiveTestHostEnvironment,
  installFakeManagedAgentBrowser,
  mkdtempForTestSync,
} from '@agent-device/test-kit';
import { createPlatformResourceCleanup } from './platform-runtime-resource-cleanup.ts';

const host = createLiveTestHostEnvironment();
const platformResourceCleanup = createPlatformResourceCleanup(host);

bindTestCommandHost();

const mockRunCmd = vi.mocked(runCmd);

afterEach(() => {
  vi.clearAllMocks();
});

async function closeBrowser(device: DeviceInfo): Promise<void> {
  const stateDir = mkdtempForTestSync('agent-device-resource-cleanup-web-close-');
  await installFakeManagedAgentBrowser(stateDir);
  await platformResourceCleanup.closeManagedBrowser({
    device,
    stateDir,
    openSessionNames: () => [],
  });
}

test('closing a web session tells agent-browser to close right away', async () => {
  mockRunCmd.mockResolvedValue({
    stdout: JSON.stringify({ success: true, data: {} }),
    stderr: '',
    exitCode: 0,
  });

  await closeBrowser(webSessionDevice(WEB_DESKTOP_DEVICE, { name: 'web-session' }));

  const closeCall = mockRunCmd.mock.calls.find(([, args]) => (args as string[]).includes('close'));
  // `node <entry> close ...`: the managed backend never runs through its `.bin` shim (#2022).
  expect(closeCall?.[0]).toBe(process.execPath);
  expect((closeCall?.[1] as string[] | undefined)?.slice(1)).toEqual([
    'close',
    '--json',
    '--session',
    'p_web-session',
  ]);
});

test.skipIf(process.platform === 'win32')(
  'closing a confined web session targets the separate browser socket',
  async () => {
    const stateDir = mkdtempForTestSync('agent-device-resource-cleanup-web-close-');
    installFakeManagedAgentBrowser(stateDir);
    const session = { name: 'remote-web' };
    const closeProxy = vi.fn(async () => {});
    startPublicNetworkProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:12345',
      beginRouteProof: () => ({
        url: 'http://agent-device-proxy-proof.invalid/fixture',
        observed: () => true,
      }),
      close: closeProxy,
    });
    mockRunCmd.mockResolvedValue({
      stdout: JSON.stringify({ success: true, data: { closed: true } }),
      stderr: '',
      exitCode: 0,
    });
    const provider = await createAgentBrowserWebProvider({
      host,
      session: webSessionBackendKey(session),
      publicNetworkOnly: true,
      stateDir,
    });
    await provider.open('https://example.test');
    await platformResourceCleanup.closeManagedBrowser({
      device: webSessionDevice(WEB_DESKTOP_DEVICE, session),
      publicNetworkOnly: true,
      stateDir,
      openSessionNames: () => [],
    });
    const closeCall = mockRunCmd.mock.calls.find(([, args]) =>
      (args as string[]).includes('close'),
    );
    expect(closeCall?.[2]?.env?.AGENT_BROWSER_SOCKET_DIR).toMatch(/[\\/]adwc[\\/]/u);
    expect(closeProxy).toHaveBeenCalledOnce();
  },
);

test('a refused web close rejects so the caller can report it', async () => {
  mockRunCmd.mockResolvedValue({
    stdout: JSON.stringify({ success: false, error: 'no active browser session' }),
    stderr: '',
    exitCode: 1,
  });

  await expect(
    closeBrowser(webSessionDevice(WEB_DESKTOP_DEVICE, { name: 'web-session' })),
  ).rejects.toThrow();
});

test('closing a non-web session never reaches the agent-browser process', async () => {
  await closeBrowser(ANDROID_EMULATOR);

  expect(mockRunCmd).not.toHaveBeenCalled();
});
