import fs from 'node:fs';
import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';

vi.mock('@agent-device/host-kit/command', () => ({
  runCmdStreaming: vi.fn(),
}));

vi.mock('@agent-device/react-native', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/react-native')>();
  return {
    ...actual,
    resolveMetroAttachServer: vi.fn(actual.resolveMetroAttachServer),
  };
});

import { runCmdStreaming } from '@agent-device/host-kit/command';
import { resolveMetroAttachServer } from '@agent-device/react-native';
import {
  createTestHostEnvironment,
  mkdtempForTestSync,
  withCapturedOutput,
  writeMetroSessionFixture,
} from '@agent-device/test-kit';
import {
  AGENT_CDP_PACKAGE,
  buildAgentCdpNpmExecArgs,
  buildAgentCdpPassthroughArgs,
  runAgentCdpCommand,
} from '../cli/commands/agent-cdp.ts';

afterEach(() => {
  vi.clearAllMocks();
});

test('cdp wrapper pins agent-cdp package version', () => {
  assert.equal(AGENT_CDP_PACKAGE, 'agent-cdp@1.6.1');
  assert.deepEqual(
    buildAgentCdpNpmExecArgs(['memory', 'usage', 'sample', '--label', 'baseline', '--gc']),
    [
      'exec',
      '--yes',
      '--package',
      'agent-cdp@1.6.1',
      '--',
      'agent-cdp',
      'memory',
      'usage',
      'sample',
      '--label',
      'baseline',
      '--gc',
    ],
  );
});

test('cdp docs hide the implementation package name', () => {
  assert.doesNotMatch(fs.readFileSync('website/docs/docs/commands.md', 'utf8'), /agent-cdp/);
  assert.doesNotMatch(
    fs.readFileSync('website/docs/docs/debugging-profiling.md', 'utf8'),
    /agent-cdp/,
  );
});

test('cdp workflow docs live in debugging and profiling guide', () => {
  assert.match(
    fs.readFileSync('website/docs/docs/commands.md', 'utf8'),
    /agent-device cdp memory usage sample --label baseline --gc/,
  );
  assert.doesNotMatch(
    fs.readFileSync('website/docs/docs/commands.md', 'utf8'),
    /React Native JS memory through CDP/,
  );
  assert.match(
    fs.readFileSync('website/docs/docs/debugging-profiling.md', 'utf8'),
    /React Native JS memory through CDP/,
  );
});

test('cdp wrapper streams through npm exec and returns downstream exit code', async () => {
  const env = { ...process.env };
  vi.mocked(runCmdStreaming).mockResolvedValueOnce({
    exitCode: 7,
    stdout: '',
    stderr: '',
  });

  const exitCode = await runAgentCdpCommand(['target', 'list'], {
    cwd: '/tmp/project',
    env,
  });

  assert.equal(exitCode, 7);
  assert.equal(vi.mocked(runCmdStreaming).mock.calls[0]?.[0], 'npm');
  assert.deepEqual(vi.mocked(runCmdStreaming).mock.calls[0]?.[1], [
    'exec',
    '--yes',
    '--package',
    'agent-cdp@1.6.1',
    '--',
    'agent-cdp',
    'target',
    'list',
  ]);
  assert.equal(vi.mocked(runCmdStreaming).mock.calls[0]?.[2]?.cwd, '/tmp/project');
  assert.equal(vi.mocked(runCmdStreaming).mock.calls[0]?.[2]?.env, env);
  assert.equal(vi.mocked(runCmdStreaming).mock.calls[0]?.[2]?.allowFailure, true);
});

test('cdp injects remote React Native dev-server public url for target discovery', async () => {
  const args = buildAgentCdpPassthroughArgs(['target', 'list'], {
    flags: {
      leaseBackend: 'android-instance',
      metroProxyBaseUrl: 'https://bridge.example.test',
      metroPublicBaseUrl: 'http://127.0.0.1:8081/',
    },
    runtime: {
      platform: 'android',
      bundleUrl:
        'https://bridge.example.test/api/metro/runtimes/runtime-1/index.bundle?platform=android&dev=true',
    },
  });

  assert.deepEqual(args, ['target', 'list', '--url', 'http://127.0.0.1:8081']);
});

test('cdp preserves explicit target url for remote sessions', () => {
  const args = buildAgentCdpPassthroughArgs(
    ['target', 'select', 'react-native:a:b', '--url', 'https://custom.example.test'],
    {
      flags: {
        leaseBackend: 'ios-instance',
        metroProxyBaseUrl: 'https://bridge.example.test',
      },
      runtime: {
        platform: 'ios',
        bundleUrl: 'https://bridge.example.test/api/metro/runtimes/runtime-1/index.bundle',
      },
    },
  );

  assert.deepEqual(args, [
    'target',
    'select',
    'react-native:a:b',
    '--url',
    'https://custom.example.test',
  ]);
});

test('cdp rejects remote bridge target discovery without React Native dev-server public url', () => {
  assert.throws(
    () =>
      buildAgentCdpPassthroughArgs(['target', 'list'], {
        flags: {
          leaseBackend: 'android-instance',
          metroProxyBaseUrl: 'https://bridge.example.test',
        },
        runtime: {
          platform: 'android',
          bundleUrl:
            'https://bridge.example.test/api/metro/runtimes/runtime-1/index.bundle?platform=android&dev=true',
        },
      }),
    /cdp remote bridge target discovery requires a React Native dev-server public base URL/,
  );
});

test('cdp passes injected remote target url to npm exec', async () => {
  vi.mocked(runCmdStreaming).mockResolvedValueOnce({
    exitCode: 0,
    stdout: '',
    stderr: '',
  });

  const exitCode = await runAgentCdpCommand(['target', 'list'], {
    cwd: process.cwd(),
    env: process.env,
    flags: {
      leaseBackend: 'ios-instance',
      metroProxyBaseUrl: 'https://bridge.example.test',
      metroPublicBaseUrl: 'http://127.0.0.1:8081',
    },
    runtime: {
      platform: 'ios',
      bundleUrl: 'https://bridge.example.test/api/metro/runtimes/runtime-2/index.bundle',
    },
  });

  assert.equal(exitCode, 0);
  assert.deepEqual(vi.mocked(runCmdStreaming).mock.calls[0]?.[1], [
    'exec',
    '--yes',
    '--package',
    'agent-cdp@1.6.1',
    '--',
    'agent-cdp',
    'target',
    'list',
    '--url',
    'http://127.0.0.1:8081',
  ]);
});

test('cdp target list adds --url only for the address the app reports', async () => {
  const stateDir = mkdtempForTestSync('agent-device-cdp-binding-');
  const appServer = { stateDir, session: 'qa', host: createTestHostEnvironment() };
  const run = async () => {
    vi.mocked(runCmdStreaming).mockResolvedValueOnce({ exitCode: 0, stdout: '', stderr: '' });
    await runAgentCdpCommand(['target', 'list'], {
      cwd: process.cwd(),
      env: process.env,
      appServer,
    });
    return vi.mocked(runCmdStreaming).mock.calls.at(-1)?.[1]?.slice(6);
  };

  assert.deepEqual(await run(), ['target', 'list']);
  // A binding can be an address only the device dials, such as an emulator's 10.0.2.2.
  for (const controlBaseUrl of ['http://10.0.2.2:8081/', 'http://127.0.0.1:8096/']) {
    writeMetroSessionFixture({ stateDir, session: 'qa', hints: { controlBaseUrl } });
    assert.deepEqual(await run(), ['target', 'list']);
  }

  vi.mocked(resolveMetroAttachServer).mockResolvedValueOnce({
    serverUrl: new URL('http://127.0.0.1:8096'),
    resolvedBy: 'app-reported',
  });
  assert.deepEqual(await run(), ['target', 'list', '--url', 'http://127.0.0.1:8096']);
});

test('cdp escapes control characters in the child output it forwards', async () => {
  vi.mocked(runCmdStreaming).mockImplementationOnce(async (_cmd, _args, options) => {
    options?.onStdoutChunk?.('Target: Page \u001b[8mhidden\u009b\n');
    options?.onStderrChunk?.('console: \u001b]0;title\u0007\n');
    return { stdout: '', stderr: '', exitCode: 0 };
  });

  const { stdout, stderr } = await withCapturedOutput(() =>
    runAgentCdpCommand(['list'], { cwd: '/tmp/project', env: {} }),
  );

  assert.equal(stdout, String.raw`Target: Page \u001b[8mhidden\u009b` + '\n');
  assert.equal(stderr, String.raw`console: \u001b]0;title\u0007` + '\n');
});
