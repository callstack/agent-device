import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { withCommandHost } from '@agent-device/host-kit/command';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import {
  createLocalAppleToolProvider,
  readApplePlistJson,
  resolveAppleToolProvider,
  runAppleToolCommand,
  runXcrun,
  simctlCommand,
  withAppleToolProvider,
  type ScopedSimctlCommand,
} from '../tool-provider.ts';
import { buildSimctlArgsForDevice, scopeSimctlArgsForDevice } from '../simctl.ts';
import type { AppleToolRequest } from '@agent-device/contracts/platform-runtime-host';
import type { DeviceInfo } from '@agent-device/kernel/device';

const IOS_SIMULATOR: DeviceInfo = {
  platform: 'apple',
  id: 'sim-1',
  name: 'iPhone 17',
  kind: 'simulator',
  target: 'mobile',
};
const LAUNCH_COMMAND = buildSimctlArgsForDevice(IOS_SIMULATOR, [
  'launch',
  'sim-1',
  'com.example.app',
]);

function compileTimeScopedSimctlProof(request: AppleToolRequest, argv: string[]): void {
  // @ts-expect-error Raw simctl argv cannot reach the provider; scope it in core/simctl.ts.
  void resolveAppleToolProvider().simctl.run(['spawn', 'sim-1', 'bridge']);
  // @ts-expect-error A literal simctl argv is not a ScopedSimctlCommand.
  void runXcrun(['simctl', 'spawn', 'sim-1', 'bridge']);
  const tool = 'simctl';
  // @ts-expect-error A tool name held in a const keeps its literal type, so it is refused too.
  void runXcrun([tool, 'spawn', 'sim-1', 'bridge']);
  const widenedTool: string = 'simctl';
  // @ts-expect-error runXcrun names every other tool it runs, so a string tool name is refused.
  void runXcrun([widenedTool, 'spawn', 'sim-1', 'bridge']);
  // @ts-expect-error An argv typed string[] may start with simctl, so it is refused.
  void runXcrun(argv);
  // @ts-expect-error Copying a scoped command drops its brand.
  void runXcrun([...LAUNCH_COMMAND]);
  // @ts-expect-error A request whose tool may be simctl goes to the simctl provider with its scoped args.
  void runXcrun([request.tool, ...request.args]);
  // @ts-expect-error A hand-built simctl argv is not a ScopedSimctlCommand.
  const handBuilt: ScopedSimctlCommand = ['simctl', 'boot', 'sim-1'];
  void handBuilt;
  // @ts-expect-error simctlCommand takes set-scoped arguments, never a raw argv.
  void simctlCommand(['boot', 'sim-1']);
}
void compileTimeScopedSimctlProof;

test('scoped Apple tool provider handles xcrun execution', async () => {
  const calls: Array<[string, string[]]> = [];
  const provider = createLocalAppleToolProvider({
    runCommand: async (cmd, args) => {
      calls.push([cmd, args]);
      return { exitCode: 0, stdout: 'ok', stderr: '' };
    },
  });

  const result = await withAppleToolProvider(provider, async () => await runXcrun(LAUNCH_COMMAND));

  assert.equal(result.stdout, 'ok');
  assert.deepEqual(calls, [['xcrun', ['simctl', 'launch', 'sim-1', 'com.example.app']]]);
});

test('scoped Apple tool provider prefers semantic simctl and devicectl hooks', async () => {
  const calls: Array<[string, string[]]> = [];
  const provider = createLocalAppleToolProvider({
    runCommand: async (cmd, args) => {
      calls.push([cmd, args]);
      return { exitCode: 0, stdout: 'generic', stderr: '' };
    },
    simctl: {
      run: async (args) => {
        calls.push(['simctl', [...args]]);
        return { exitCode: 0, stdout: 'simctl', stderr: '' };
      },
    },
    devicectl: {
      run: async (args) => {
        calls.push(['devicectl', args]);
        return { exitCode: 0, stdout: 'devicectl', stderr: '' };
      },
    },
  });

  const simctlResult = await withAppleToolProvider(
    provider,
    async () => await runXcrun(LAUNCH_COMMAND),
  );
  const devicectlResult = await withAppleToolProvider(
    provider,
    async () => await runXcrun(['devicectl', 'device', 'info', 'details']),
  );

  assert.equal(simctlResult.stdout, 'simctl');
  assert.equal(devicectlResult.stdout, 'devicectl');
  assert.deepEqual(calls, [
    ['simctl', ['launch', 'sim-1', 'com.example.app']],
    ['devicectl', ['device', 'info', 'details']],
  ]);
});

test('simctlCommand prefixes set-scoped arguments with the tool name and freezes the argv', () => {
  const command = simctlCommand(
    scopeSimctlArgsForDevice({ ...IOS_SIMULATOR, simulatorSetPath: '/tmp/tenant/simulator-set' }, [
      'boot',
      'sim-1',
    ]),
  );

  assert.deepEqual(command, ['simctl', '--set', '/tmp/tenant/simulator-set', 'boot', 'sim-1']);
  assert.ok(Object.isFrozen(command));
});

test('runXcrun hands a scoped simctl command to the simctl provider with its set intact', async () => {
  const received: Array<readonly string[]> = [];
  const provider = createLocalAppleToolProvider({
    simctl: {
      run: async (args) => {
        received.push(args);
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    },
  });
  const command = buildSimctlArgsForDevice(
    { ...IOS_SIMULATOR, simulatorSetPath: '/tmp/tenant/simulator-set' },
    ['boot', 'sim-1'],
  );

  await withAppleToolProvider(provider, async () => await runXcrun(command));

  assert.deepEqual(received, [['--set', '/tmp/tenant/simulator-set', 'boot', 'sim-1']]);
});

test('scoped Apple tool provider exposes plist JSON reads as semantic operation', async () => {
  const provider = createLocalAppleToolProvider({
    runCommand: async () => {
      throw new Error('generic command fallback should not be used for plist reads');
    },
    plist: {
      readJson: async (plistPath) => ({ plistPath, ok: true }),
    },
  });

  const result = await withAppleToolProvider(
    provider,
    async () => await readApplePlistJson('/tmp/Runner.xctestrun'),
  );

  assert.deepEqual(result, { plistPath: '/tmp/Runner.xctestrun', ok: true });
});

test('scoped Apple tool provider handles non-xcrun tool execution', async () => {
  const calls: Array<[string, string[]]> = [];
  const provider = createLocalAppleToolProvider({
    runCommand: async (cmd, args) => {
      calls.push([cmd, args]);
      return { exitCode: 0, stdout: 'focused', stderr: '' };
    },
  });

  const result = await withAppleToolProvider(
    provider,
    async () => await runAppleToolCommand('open', ['-a', 'Simulator']),
  );

  assert.equal(result.stdout, 'focused');
  assert.deepEqual(calls, [['open', ['-a', 'Simulator']]]);
});

test('local Apple tool provider exposes macOS host operations as semantic methods', async () => {
  const calls: Array<[string, string[], string | undefined]> = [];
  const provider = createLocalAppleToolProvider({
    runCommand: async (cmd, args, options) => {
      // The bundle open's LaunchServices registration probe is the seam's own read, asserted in
      // launch-services-registration.test.ts; this routing test only reports it as listing the bundle.
      if (cmd === '/usr/bin/lsappinfo') {
        return { exitCode: 0, stdout: 'ASN:0x0-0x1234-"Demo":\n', stderr: '' };
      }
      if (cmd === 'ps') {
        return { exitCode: 0, stdout: '    1     0 /sbin/launchd\n', stderr: '' };
      }
      calls.push([cmd, args, typeof options?.stdin === 'string' ? options.stdin : undefined]);
      if (cmd === 'pbpaste') {
        return { exitCode: 0, stdout: 'copied\r\n', stderr: '' };
      }
      if (cmd === 'osascript' && args.join(' ').includes('get dark mode')) {
        return { exitCode: 0, stdout: 'false\n', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  });
  const host = provider.macosHost;
  assert.ok(host);

  await host.openBundle('com.example.demo', 'demo://open');
  await host.openTarget('https://example.test');
  await host.writeClipboard('secret');
  const clipboard = await host.readClipboard();
  const darkMode = await host.readDarkMode();
  await host.setDarkMode(true);

  assert.equal(clipboard, 'copied');
  assert.equal(darkMode, false);
  assert.deepEqual(calls, [
    ['open', ['-b', 'com.example.demo', 'demo://open'], undefined],
    ['open', ['https://example.test'], undefined],
    ['pbcopy', [], 'secret'],
    ['pbpaste', [], undefined],
    [
      'osascript',
      ['-e', 'tell application "System Events" to tell appearance preferences to get dark mode'],
      undefined,
    ],
    [
      'osascript',
      [
        '-e',
        'tell application "System Events" to tell appearance preferences to set dark mode to true',
      ],
      undefined,
    ],
  ]);
});

async function runFakeSimctl(script: string, maxStdoutChars: number) {
  const bin = mkdtempForTestSync('agent-device-fake-xcrun-');
  try {
    fs.writeFileSync(path.join(bin, 'xcrun'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    const host = { env: { PATH: `${bin}:${process.env.PATH ?? ''}` }, cwd: bin };
    return await withCommandHost({ host, requestEnv: undefined }, async () => {
      const options = { allowFailure: true, maxStdoutChars };
      return await createLocalAppleToolProvider().simctl.run(
        scopeSimctlArgsForDevice(IOS_SIMULATOR, ['launch', 'sim-1']),
        options,
      );
    });
  } finally {
    fs.rmSync(bin, { recursive: true, force: true });
  }
}

// 200 lines of 10 characters each: "line-0001\n" ... "line-0200\n".
const TEN_CHAR_LINES = String.raw`for n in $(seq 1 200); do printf 'line-%04d\n' $n; done`;

test('local simctl returns only whole lines when the cap cuts inside a line', async () => {
  const result = await runFakeSimctl(`${TEN_CHAR_LINES}\necho warned >&2\nexit 3`, 35);

  assert.equal(result.stdout, 'line-0198\nline-0199\nline-0200\n');
  assert.equal(result.stderr, '');
  assert.equal(result.exitCode, 3);
});

test('local simctl keeps the first line when the cap cuts exactly on a line boundary', async () => {
  const result = await runFakeSimctl(TEN_CHAR_LINES, 30);

  assert.equal(result.stdout, 'line-0198\nline-0199\nline-0200\n');
});

test('local simctl returns nothing when one line outgrows the cap, and all when it fits', async () => {
  assert.equal(
    (await runFakeSimctl("printf 'a-very-long-single-line-without-newline'", 10)).stdout,
    '',
  );
  assert.equal((await runFakeSimctl(String.raw`printf 'short\n'`, 10)).stdout, 'short\n');
});
