import { expect, test, vi } from 'vitest';
import type { NetworkDumpInput } from '@agent-device/contracts/network-runtime';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import { resolveAppLogRedactionConfig } from '@agent-device/capture-kit/app-log-files';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { dumpAppleNetworkTraffic } from './runtime.ts';

const simulator: DeviceInfo = {
  platform: 'apple',
  appleOs: 'ios',
  id: 'sim-1',
  name: 'iPhone',
  kind: 'simulator',
  target: 'mobile',
  booted: true,
};

test('recovers an empty iOS simulator dump from bounded simctl log history', async () => {
  const runSimctl = vi.fn(async () => ({
    stdout: [
      'Timestamp               Ty Process[PID:TID]',
      '2026-08-10T10:00:00Z GET https://recovered.example.test status=200',
    ].join('\n'),
    stderr: '',
    exitCode: 0,
  }));
  const result = await dumpAppleNetworkTraffic(
    host({ runSimctl }),
    simulator,
    input({ appLogSnapshot: { state: 'active', startedAt: 1_000 } }),
    new AbortController().signal,
  );

  expect(result).toMatchObject({
    source: 'app-log',
    backend: 'ios-simulator',
    dump: { entries: [{ url: 'https://recovered.example.test' }] },
  });
  expect(result.source).toBe('app-log');
  if (result.source !== 'app-log') throw new Error('expected app-log result');
  expect(result.notes[0]).toContain('Recovered 1 iOS simulator HTTP entry');
  expect(runSimctl).toHaveBeenCalledWith(
    expect.objectContaining({
      tool: 'simctl',
      args: expect.arrayContaining(['spawn', 'sim-1', '--start', '@1']),
      timeoutMs: 4_000,
    }),
    expect.any(AbortSignal),
  );
});

test.each([
  ['a session start', { state: 'active', startedAt: 1_000 } as const, ['--start', '@1']],
  ['no session start', undefined, ['--last', '5m']],
])(
  'scopes the whole log-show argv of a scoped-set simulator after %s',
  async (_label, snapshot, window) => {
    const runSimctl = vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 }));
    await dumpAppleNetworkTraffic(
      host({ runSimctl }),
      { ...simulator, simulatorSetPath: '/tmp/scoped-set' },
      input(snapshot ? { appLogSnapshot: snapshot } : {}),
      new AbortController().signal,
    );

    expect(runSimctl).toHaveBeenCalledWith(
      {
        tool: 'simctl',
        args: [
          '--set',
          '/tmp/scoped-set',
          'spawn',
          'sim-1',
          'log',
          'show',
          '--style',
          'compact',
          '--info',
          '--predicate',
          expect.any(String),
          ...window,
        ],
        allowFailure: true,
        timeoutMs: 4_000,
        maxStdoutChars: 2_048_000,
      },
      expect.any(AbortSignal),
    );
  },
);

test('preserves the simulator no-HTTP explanation after recovery returns app lines', async () => {
  const result = await dumpAppleNetworkTraffic(
    host({
      runSimctl: async () => ({
        stdout: '2026-08-10T10:00:00Z application diagnostic only\n',
        stderr: '',
        exitCode: 0,
      }),
    }),
    simulator,
    input({ appLogSnapshot: { state: 'ended', startedAt: 1_000 } }),
    new AbortController().signal,
  );

  expect(result.source).toBe('app-log');
  expect(result.notes).toEqual([
    expect.stringContaining('none looked like HTTP traffic'),
    expect.stringContaining('No HTTP(s) entries were found in recent iOS simulator app logs'),
  ]);
});

test('a simulator log history that times out degrades the dump instead of failing it', async () => {
  const runSimctl = vi.fn(async () => {
    throw new AppError('COMMAND_FAILED', 'xcrun timed out after 4000ms', { timeoutMs: 4_000 });
  });
  const result = await dumpAppleNetworkTraffic(
    host({ runSimctl }),
    simulator,
    input({ appLogSnapshot: { state: 'active', startedAt: 1_000 } }),
    new AbortController().signal,
  );

  if (result.source !== 'app-log') throw new Error('expected app-log result');
  expect(result.dump.entries).toEqual([]);
  expect(result.notes).toEqual([
    expect.stringContaining('did not answer within 4 s'),
    expect.stringContaining('react-devtools inspect @c<id>'),
  ]);
});

test('parses macOS session app-log traffic without loading simulator recovery', async () => {
  const runSimctl = vi.fn();
  const result = await dumpAppleNetworkTraffic(
    host({
      runSimctl,
      text: '2026-08-10T10:00:00Z GET https://mac.example.test status=204\n',
    }),
    { ...simulator, appleOs: 'macos', kind: 'device', target: 'desktop' },
    input(),
    new AbortController().signal,
  );
  expect(result).toMatchObject({
    source: 'app-log',
    backend: 'macos',
    dump: { entries: [{ url: 'https://mac.example.test', status: 204 }] },
  });
  expect(runSimctl).not.toHaveBeenCalled();
});

// Lines from `simctl log show` for a React Native app whose process is named after its executable
// ("shopapp"), not its bundle id ("com.example.app"). Sanitized from a real capture on iOS 27.0.
const EXECUTABLE_PROCESS_LINES = [
  '2026-12-08 18:22:54.452 Df launchd_sim[49265:289dd03] [user/501/UIKitApplication:com.example.app[3a4d][rb-legacy]:] internal event: WILL_SPAWN, code = 0',
  '2026-12-08 18:23:18.949 Df shopapp[54060:289df32] [com.apple.network:connection] [C8 19FC8AD4 IPv4#d14d88ad:8797 tcp, url: http://127.0.0.1:8797/products, definite, attribution: developer, context: com.apple.CFNetwork.NSURLSession.{AE870274}{(null)}{Y}{2}{0x0} (private), proc: 4376A7C1, delegated upid: 0] start',
  '2026-12-08 18:23:18.950 Df shopapp[54060:289df32] [com.apple.network:connection] [C9 C60250F8 IPv4#d14d88ad:8797 tcp, url: http://127.0.0.1:8797/stock, definite, attribution: developer, context: com.apple.CFNetwork.NSURLSession.{AE870274}{(null)}{Y}{2}{0x0} (private), proc: 4376A7C1, delegated upid: 0] start',
  '2026-12-08 18:23:19.052 Df shopapp[54060:289f072] [com.apple.CFNetwork:Summary] Task <6B0E8553>.<2> summary for task success {transaction_duration_ms=103, response_status=200, connection=9, protocol="http/1.1", request_bytes=208, response_bytes=230, cache_hit=false}',
  '2026-12-08 18:23:19.753 Df shopapp[54060:289f072] [com.apple.CFNetwork:Summary] Task <10B685ED>.<1> summary for task success {transaction_duration_ms=805, response_status=200, connection=8, protocol="http/1.1", request_bytes=209, response_bytes=383, cache_hit=false}',
];
const LOG_HEADER = 'Timestamp               Ty Process[PID:TID]';

/** Runs one recovery and returns the log show predicate it sent. */
async function recoveryPredicate(
  options: Omit<Parameters<typeof host>[0], 'runSimctl' | 'text'> & { appBundleId?: string },
  stdout = '',
) {
  const predicates: string[] = [];
  await dumpAppleNetworkTraffic(
    host({
      ...options,
      text: '',
      runSimctl: async (request) => {
        predicates.push(request.args[request.args.indexOf('--predicate') + 1] ?? '');
        return { stdout, stderr: '', exitCode: 0 };
      },
    }),
    simulator,
    input({
      appLogSnapshot: { state: 'ended', startedAt: 1_000 },
      ...(options.appBundleId ? { appBundleId: options.appBundleId } : {}),
    }),
    new AbortController().signal,
  );
  expect(predicates).toHaveLength(1);
  return predicates[0] as string;
}

test('simulator recovery scopes the log show to the app install path and parses its CFNetwork lines', async () => {
  const containerRequests: unknown[] = [];
  const logShowPredicates: string[] = [];
  const result = await dumpAppleNetworkTraffic(
    host({
      text: '',
      appContainer: '/containers/Bundle/AAAA/Shop.app',
      containerRequests,
      runSimctl: async (request) => {
        logShowPredicates.push(request.args[request.args.indexOf('--predicate') + 1] ?? '');
        return {
          stdout: [LOG_HEADER, ...EXECUTABLE_PROCESS_LINES].join('\n'),
          stderr: '',
          exitCode: 0,
        };
      },
    }),
    { ...simulator, simulatorSetPath: '/tmp/scoped-set' },
    input({ appLogSnapshot: { state: 'ended', startedAt: 1_000 } }),
    new AbortController().signal,
  );

  expect(containerRequests).toEqual([
    {
      tool: 'simctl',
      args: ['--set', '/tmp/scoped-set', 'get_app_container', 'sim-1', 'com.example.app', 'app'],
      allowFailure: true,
      timeoutMs: 4_000,
    },
  ]);
  expect(logShowPredicates).toEqual([
    'processImagePath BEGINSWITH "/containers/Bundle/AAAA/Shop.app/"',
  ]);
  if (result.source !== 'app-log') throw new Error('expected app-log result');
  expect(result.dump.entries).toEqual([
    expect.objectContaining({ url: 'http://127.0.0.1:8797/stock', status: 200, durationMs: 103 }),
    expect.objectContaining({
      url: 'http://127.0.0.1:8797/products',
      status: 200,
      durationMs: 805,
    }),
  ]);
  expect(result.notes.join(' ')).not.toContain('none looked like HTTP traffic');
});

test('apps that share an executable name or overlap in bundle id and subsystem get only their own install', async () => {
  const shop = await recoveryPredicate({
    appBundleId: 'com.example.shop',
    appContainer: '/containers/Bundle/AAAA/Runner.app',
  });
  const beta = await recoveryPredicate({
    appBundleId: 'com.example.shop.beta',
    appContainer: '/containers/Bundle/BBBB/Runner.app',
  });

  expect(shop).toBe('processImagePath BEGINSWITH "/containers/Bundle/AAAA/Runner.app/"');
  expect(beta).toBe('processImagePath BEGINSWITH "/containers/Bundle/BBBB/Runner.app/"');
  // `subsystem CONTAINS "com.example.shop"` would admit the beta app's lines, and a name clause
  // would admit any other Runner; neither is part of the predicate.
  for (const predicate of [shop, beta]) {
    expect(predicate).not.toMatch(/subsystem|process ==|senderImagePath|ENDSWITH|\bOR\b/);
  }
});

test.each([
  ['an empty answer', { stdout: '\n', stderr: '', exitCode: 0 }],
  ['the (null) sentinel', { stdout: '(null)\n', stderr: '', exitCode: 0 }],
  ['a failed lookup', { stdout: '', stderr: 'not installed', exitCode: 1 }],
  ['a parent of app bundles', { stdout: '/Applications\n', stderr: '', exitCode: 0 }],
  [
    'a path that is not an app bundle',
    { stdout: '/containers/Bundle/AAAA\n', stderr: '', exitCode: 0 },
  ],
  ['a relative path', { stdout: 'Shop.app\n', stderr: '', exitCode: 0 }],
  [
    'a path with a parent segment',
    { stdout: '/containers/../Shop.app\n', stderr: '', exitCode: 0 },
  ],
  ['a bare .app name', { stdout: '/containers/.app\n', stderr: '', exitCode: 0 }],
  ['a timed-out lookup', new AppError('COMMAND_FAILED', 'simctl timed out', { timeoutMs: 4_000 })],
  ['a lookup that cannot start', new AppError('COMMAND_FAILED', 'spawn simctl ENOENT', {})],
])(
  'simulator recovery skips history after %s instead of widening its scope',
  async (_label, lookup) => {
    const logShow = vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 }));
    const result = await dumpAppleNetworkTraffic(
      host({ text: '', containerLookup: lookup, runSimctl: logShow }),
      simulator,
      input({ appLogSnapshot: { state: 'ended', startedAt: 1_000 } }),
      new AbortController().signal,
    );

    expect(logShow).not.toHaveBeenCalled();
    if (result.source !== 'app-log') throw new Error('expected app-log result');
    expect(result.notes).toContainEqual(expect.stringContaining('install path of the app'));
  },
);

test.each(['-h', '--help', '-x'])(
  'an app id that starts with a dash never reaches simctl: %s',
  async (appBundleId) => {
    const containerRequests: unknown[] = [];
    const logShow = vi.fn();

    await expect(
      dumpAppleNetworkTraffic(
        host({ text: '', containerRequests, runSimctl: logShow }),
        simulator,
        input({ appBundleId, appLogSnapshot: { state: 'ended', startedAt: 1_000 } }),
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      code: 'INVALID_ARGS',
      details: { reason: 'network-history-app-id-invalid' },
    });
    expect(containerRequests).toEqual([]);
    expect(logShow).not.toHaveBeenCalled();
  },
);

test('history asks the runner for output capped by the scan budget', async () => {
  const requests: { maxStdoutChars?: number }[] = [];
  const result = await dumpAppleNetworkTraffic(
    host({
      text: '',
      runSimctl: async (request) => {
        requests.push(request);
        return { stdout: `${EXECUTABLE_PROCESS_LINES[1]}\n`, stderr: '', exitCode: 0 };
      },
    }),
    simulator,
    input({ maxScanLines: 100, appLogSnapshot: { state: 'ended', startedAt: 1_000 } }),
    new AbortController().signal,
  );

  expect(requests).toEqual([expect.objectContaining({ maxStdoutChars: 51_200 })]);
  if (result.source !== 'app-log') throw new Error('expected app-log result');
  expect(result.dump.entries.map((entry) => entry.url)).toEqual(['http://127.0.0.1:8797/products']);
});

test('a canceled request is not swallowed by the app lookup', async () => {
  const controller = new AbortController();
  const cancellation = new Error('canceled');
  controller.abort(cancellation);

  await expect(
    dumpAppleNetworkTraffic(
      host({ text: '', containerLookup: cancellation, runSimctl: vi.fn() }),
      simulator,
      input({ appLogSnapshot: { state: 'ended', startedAt: 1_000 } }),
      controller.signal,
    ),
  ).rejects.toBe(cancellation);
});

const TOKEN_LINE =
  '2026-12-08 18:23:18.949 Df shopapp[54060:289df32] [com.apple.network:connection] [C8 19FC8AD4 IPv4#d14d88ad:443 tcp, url: https://api.example.test/v1/items?token=abc123, definite] start';

// A secret at the end of the line, so a pattern can end in the line terminator.
const TRAILING_SECRET_LINE = `${TOKEN_LINE} secret=xyz789`;

test.each([
  ['a pattern inside the line', String.raw`token=\w+`, TOKEN_LINE, 'abc123'],
  [
    'a pattern that consumes the line terminator',
    String.raw`secret=\w+\n`,
    TRAILING_SECRET_LINE,
    'xyz789',
  ],
])('simulator recovery redacts recovered lines with %s', async (_label, pattern, line, secret) => {
  const result = await dumpAppleNetworkTraffic(
    host({
      text: '',
      env: { AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: pattern },
      runSimctl: async () => ({
        stdout: `${LOG_HEADER}\n${line}\n`,
        stderr: '',
        exitCode: 0,
      }),
    }),
    simulator,
    input({ appLogSnapshot: { state: 'ended', startedAt: 1_000 } }),
    new AbortController().signal,
  );

  if (result.source !== 'app-log') throw new Error('expected app-log result');
  expect(JSON.stringify(result.dump)).not.toContain(secret);
  expect(result.dump.entries[0]?.url).toContain('https://api.example.test/v1/items');
});

test('a final recovery fragment without a newline is redacted without one', async () => {
  const result = await dumpAppleNetworkTraffic(
    host({
      text: '',
      env: { AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: String.raw`token=\w+` },
      runSimctl: async () => ({ stdout: TOKEN_LINE, stderr: '', exitCode: 0 }),
    }),
    simulator,
    input({ appLogSnapshot: { state: 'ended', startedAt: 1_000 } }),
    new AbortController().signal,
  );

  expect(JSON.stringify(result)).not.toContain('abc123');
});

// A sequential pre-replacement in the recovery window would consume part of the escaped value
// before the escape-reading rules met it; the shared renderer meets PREFIX and the anchored
// whole-value rule on the same original record, so the suffix stays hidden.
test('simulator recovery covers an escaped overlapping value on its own records', async () => {
  const result = await dumpAppleNetworkTraffic(
    host({
      text: '',
      env: { AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: 'PREFIX,^PREFIXPRIVATE$' },
      runSimctl: async () => ({
        stdout:
          [
            LOG_HEADER,
            String.raw`2026-12-08 18:23:18.949 Df shopapp[54060:289df32] GET https://api.example.test/items status=200 body: PREFIX\u0050RIVATE`,
          ].join('\n') + '\n',
        stderr: '',
        exitCode: 0,
      }),
    }),
    simulator,
    input({ include: 'all', appLogSnapshot: { state: 'ended', startedAt: 1_000 } }),
    new AbortController().signal,
  );

  if (result.source !== 'app-log') throw new Error('expected app-log result');
  expect(result.dump.entries[0]?.requestBody).toBe('[REDACTED]');
  expect(JSON.stringify(result)).not.toContain('RIVATE');
});

// The rule consumes the first record's terminator; the second record is its own and keeps its
// body — the rule never reached across the record boundary, and neither record glued to the
// other.
test('a newline-consuming rule meets one recovered record without reaching the next', async () => {
  const result = await dumpAppleNetworkTraffic(
    host({
      text: '',
      env: { AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: String.raw`SYNTHNL\n` },
      runSimctl: async () => ({
        stdout: [
          LOG_HEADER,
          '2026-12-08 18:23:18.949 Df shopapp[54060:289df32] GET https://api.example.test/one status=200 body: SYNTHNL',
          '2026-12-08 18:23:19.000 Df shopapp[54060:289df32] GET https://api.example.test/two status=200 body: SYNTHOTHER',
        ].join('\n'),
        stderr: '',
        exitCode: 0,
      }),
    }),
    simulator,
    input({ appLogSnapshot: { state: 'ended', startedAt: 1_000 } }),
    new AbortController().signal,
  );

  if (result.source !== 'app-log') throw new Error('expected app-log result');
  expect(result.dump.entries.map((entry) => entry.url)).toEqual([
    'https://api.example.test/two',
    'https://api.example.test/one',
  ]);
  expect(JSON.stringify(result)).not.toContain('SYNTHNL');
});

// A kept line keeps its own termination when the trailing fragment is blank or ignored: the
// filtering does not take the kept records' terminators with it.
test('a kept history line keeps its termination when the trailing fragment is ignored', async () => {
  const result = await dumpAppleNetworkTraffic(
    host({
      text: '',
      env: { AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: String.raw`SYNTHNL\n` },
      runSimctl: async () => ({
        stdout: [
          LOG_HEADER,
          '2026-12-08 18:23:18.949 Df shopapp[54060:289df32] GET https://api.example.test/one status=200 body: SYNTHNL',
          LOG_HEADER,
        ].join('\n'),
        stderr: '',
        exitCode: 0,
      }),
    }),
    simulator,
    input({ appLogSnapshot: { state: 'ended', startedAt: 1_000 } }),
    new AbortController().signal,
  );

  if (result.source !== 'app-log') throw new Error('expected app-log result');
  expect(JSON.stringify(result)).not.toContain('SYNTHNL');
  expect(result.dump.entries[0]?.url).toBe('https://api.example.test/one');
});

// The budget caps the assembled eligible records: 100 complete rows plus the eligible fragment
// are 101 candidates, and the note and the scan both report the capped 100.
test('the scan budget caps assembled history records including the fragment', async () => {
  const httpLine =
    '2026-12-08 18:23:18.949 Df shopapp[54060:289df32] GET https://api.example.test/first status=200';
  const fillers = Array.from(
    { length: 99 },
    (_, index) =>
      `2026-12-08 18:23:18.${String(index).padStart(3, '0')} Df shopapp[54060:289df32] filler ${index}`,
  );
  const fragmentLine =
    '2026-12-08 18:23:19.999 Df shopapp[54060:289df32] GET https://api.example.test/last status=200';
  const result = await dumpAppleNetworkTraffic(
    host({
      text: '',
      runSimctl: async () => ({
        stdout: `${LOG_HEADER}\n${[httpLine, ...fillers].join('\n')}\n${fragmentLine}`,
        stderr: '',
        exitCode: 0,
      }),
    }),
    simulator,
    input({ maxScanLines: 100, appLogSnapshot: { state: 'ended', startedAt: 1_000 } }),
    new AbortController().signal,
  );

  if (result.source !== 'app-log') throw new Error('expected app-log result');
  expect(result.notes.join(' ')).toContain('100 app log lines scanned');
  // The capped window keeps the newest 100 records: the fragment is its own entry, and the
  // displaced first row surfaces nowhere.
  expect(result.dump.entries.map((entry) => entry.url)).toEqual(['https://api.example.test/last']);
});

// A recovered line carrying a carriage return meets a whole-value rule on its body field: the
// readers reach the value before the carriage return, and the display trims it away.
test('a recovered CRLF line meets a whole-value rule on its body field', async () => {
  const result = await dumpAppleNetworkTraffic(
    host({
      text: '',
      env: { AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: '^SECRET$' },
      runSimctl: async () => ({
        stdout: `${LOG_HEADER}\n2026-12-08 18:23:18.949 Df shopapp[54060:289df32] GET https://api.example.test/cr status=200 body: SECRET\r\n`,
        stderr: '',
        exitCode: 0,
      }),
    }),
    simulator,
    input({ include: 'all', appLogSnapshot: { state: 'ended', startedAt: 1_000 } }),
    new AbortController().signal,
  );

  if (result.source !== 'app-log') throw new Error('expected app-log result');
  expect(result.dump.entries[0]?.requestBody).toBe('[REDACTED]');
  expect(JSON.stringify(result)).not.toContain('SECRET');
});

test('an invalid redaction pattern leaves an empty history window as empty', async () => {
  const result = await dumpAppleNetworkTraffic(
    host({
      text: '',
      env: { AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: '(' },
      runSimctl: async () => ({ stdout: `${LOG_HEADER}\n`, stderr: '', exitCode: 0 }),
    }),
    simulator,
    input({ appLogSnapshot: { state: 'ended', startedAt: 1_000 } }),
    new AbortController().signal,
  );

  if (result.source !== 'app-log') throw new Error('expected app-log result');
  expect(result.notes.join(' ')).not.toContain('AGENT_DEVICE_APP_LOG_REDACT_PATTERNS');
});

test('an invalid redaction pattern skips history instead of failing the dump', async () => {
  const result = await dumpAppleNetworkTraffic(
    host({
      text: '',
      env: { AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: '(' },
      runSimctl: async () => ({
        stdout: `${LOG_HEADER}\n${TOKEN_LINE}\n`,
        stderr: '',
        exitCode: 0,
      }),
    }),
    simulator,
    input({ appLogSnapshot: { state: 'ended', startedAt: 1_000 } }),
    new AbortController().signal,
  );

  if (result.source !== 'app-log') throw new Error('expected app-log result');
  expect(result.dump.entries).toEqual([]);
  expect(JSON.stringify(result)).not.toContain('abc123');
  expect(result.notes).toContainEqual(expect.stringContaining('Skipped iOS simulator log history'));
});

// A synthetic harmless marker, spelled with a JSON escape: the raw-line rule cannot match the log
// spelling, but the value JSON decoding yields matches it.
const DECODED_JSON_LINE = String.raw`2026-12-08 18:23:18.949 Df shopapp[54060:289df32] {"method":"GET","url":"https://api.example.test/v1/items?token\u003dSYNTHAPPMARKER","statusCode":200}`;

test('the live window redacts a secret that only matches after JSON decoding', async () => {
  const result = await dumpAppleNetworkTraffic(
    host({
      text: `${DECODED_JSON_LINE}\n`,
      env: { AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: String.raw`token=\w+` },
      runSimctl: vi.fn(),
    }),
    simulator,
    input({ appLogSnapshot: { state: 'active', startedAt: 1_000 } }),
    new AbortController().signal,
  );

  if (result.source !== 'app-log') throw new Error('expected app-log result');
  expect(result.dump.entries).toHaveLength(1);
  // The rule replaces its whole match in the decoded URL; the raw line carries the same redaction.
  expect(result.dump.entries[0]?.url).toBe('https://api.example.test/v1/items?[REDACTED]');
  expect(JSON.stringify(result)).not.toContain('SYNTHAPPMARKER');
});

test('simulator recovery redacts a secret that only matches after JSON decoding', async () => {
  const result = await dumpAppleNetworkTraffic(
    host({
      text: '',
      env: { AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: String.raw`token=\w+` },
      runSimctl: async () => ({
        stdout: `${LOG_HEADER}\n${DECODED_JSON_LINE}\n`,
        stderr: '',
        exitCode: 0,
      }),
    }),
    simulator,
    input({ appLogSnapshot: { state: 'ended', startedAt: 1_000 } }),
    new AbortController().signal,
  );

  if (result.source !== 'app-log') throw new Error('expected app-log result');
  expect(result.dump.entries).toHaveLength(1);
  expect(result.dump.entries[0]?.url).toBe('https://api.example.test/v1/items?[REDACTED]');
  expect(JSON.stringify(result)).not.toContain('SYNTHAPPMARKER');
});

test('an invalid redaction pattern refuses the windows before any history subprocess runs', async () => {
  const runSimctl = vi.fn();
  const result = await dumpAppleNetworkTraffic(
    host({
      text: `${DECODED_JSON_LINE}\n`,
      env: { AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: '(' },
      runSimctl,
    }),
    simulator,
    input({ appLogSnapshot: { state: 'ended', startedAt: 1_000 } }),
    new AbortController().signal,
  );

  if (result.source !== 'app-log') throw new Error('expected app-log result');
  expect(result.dump.entries).toEqual([]);
  // The windows were refused before any line was read, so no scan counts moved and simctl never ran.
  expect(result.dump.scannedLines).toBe(0);
  expect(result.dump.matchedLines).toBe(0);
  expect(runSimctl).not.toHaveBeenCalled();
  expect(JSON.stringify(result)).not.toContain('SYNTHAPPMARKER');
  expect(result.notes).toContainEqual(expect.stringContaining('Skipped iOS simulator log history'));
  expect(result.notes.some((note) => note.includes('No HTTP(s) entries'))).toBe(false);
});

function input(overrides: Partial<NetworkDumpInput> = {}): NetworkDumpInput {
  return {
    sessionId: 'one',
    lifetimeId: 'lifetime-1',
    appBundleId: 'com.example.app',
    maxEntries: 25,
    include: 'summary' as const,
    maxPayloadChars: 2048,
    maxScanLines: 4000,
    ...overrides,
  };
}

/** Stands in for simctl: the app container lookup is answered, every other call is the log show under test. */
function simctlWithLogShow(options: {
  logShow: PlatformRuntimeHost['appleTools']['run'];
  appContainer?: string;
  containerLookup?: Error | { stdout: string; stderr: string; exitCode: number };
  containerRequests?: unknown[];
}): PlatformRuntimeHost['appleTools']['run'] {
  return async (request, signal) => {
    if (!request.args.includes('get_app_container')) return await options.logShow(request, signal);
    options.containerRequests?.push(request);
    if (options.containerLookup instanceof Error) throw options.containerLookup;
    return (
      options.containerLookup ?? {
        stdout: `${options.appContainer ?? '/containers/Example.app'}\n`,
        stderr: '',
        exitCode: 0,
      }
    );
  };
}

function host(options: {
  text?: string;
  runSimctl: PlatformRuntimeHost['appleTools']['run'];
  appContainer?: string;
  containerLookup?: Error | { stdout: string; stderr: string; exitCode: number };
  containerRequests?: unknown[];
  env?: NodeJS.ProcessEnv;
}): PlatformRuntimeHost {
  return {
    ...unusedAppLogHost(),
    hostEnvironment: { env: options.env ?? {}, cwd: '/tmp' },
    networkScanRedaction: resolveAppLogRedactionConfig(options.env ?? {}),
    commands: {
      which: async () => undefined,
      run: async () => {
        throw new Error('generic command runner must not own Apple network recovery');
      },
    },
    appleTools: {
      isXcrunAvailable: async () => true,
      run: simctlWithLogShow({ logShow: options.runSimctl, ...options }),
    },
    appLogs: {
      readRecent: async () => ({
        path: '/sessions/one/app.log',
        exists: options.text !== undefined,
        text: options.text ?? '',
        skippedLines: 0,
      }),
      readProcessMarker: async () => ({ status: 'missing' }),
    },
    networkTransports: { resolve: async () => ({ mode: 'local' }) },
  };
}

function unusedAppLogHost(): Omit<
  PlatformRuntimeHost,
  'appleTools' | 'commands' | 'appLogs' | 'networkTransports' | 'hostEnvironment'
> {
  return {
    toolchains: { prepare: async () => {} },
    artifacts: {
      resolveSession: () => ({
        outputPath: '/sessions/one/app.log',
        pidPath: '/sessions/one/app-log.pid',
      }),
    },
    outputs: {
      openAppend: async () => {
        throw new Error('unused');
      },
      readTail: async () => '',
    },
    processes: {
      start: async () => {
        throw new Error('unused');
      },
      readMarker: async () => ({ status: 'missing' }),
      clearMarker: async () => {},
      inspect: async () => 'missing',
      terminate: async () => 'already-missing',
    },
    processTransports: { resolve: async () => ({ mode: 'local' }) },
    clock: { now: () => 1, sleep: async () => {} },
    deviceReadiness: {
      applePhysical: { ensureConnected: async () => {} },
      appleAutomation: {
        keepHot: () => {},
        markBooted: () => {},
        wasRecentlyObservedBooted: async () => false,
      },
      androidEmulator: {
        discover: async () => [],
        launch: async () => 1,
        terminate: async () => {},
      },
    },
    deviceShutdown: {
      apple: {
        shutdownTarget: async () => ({ success: true, exitCode: 0, stdout: '', stderr: '' }),
      },
      android: {
        shutdownTarget: async () => ({ success: true, exitCode: 0, stdout: '', stderr: '' }),
      },
    },
    screenRecording: {
      outputs: { prepare: async () => {} },
      apple: {
        availability: async () => ({ available: true }),
        runRunner: async () => ({}),
        startSimulator: async () => {
          throw new Error('unused');
        },
        inspectProcess: async () => 'missing',
        terminateProcess: async () => 'already-missing',
        inspectRunner: async () => 'missing',
        retrieveRunnerRecording: async () => {},
        captureClockAnchor: async () => undefined,
        isRunnerBundleId: async () => false,
      },
      android: {
        resolve: async () => {
          throw new Error('unused');
        },
      },
      harmony: {
        start: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
        stop: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
        findMedia: async () => undefined,
        stageMedia: async () => false,
        stagedFileSize: async () => undefined,
        pull: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
        remove: async () => true,
        removeMedia: async () => true,
      },
      web: { resolve: async () => undefined },
      finalize: { complete: async () => ({}) },
    },
  } as unknown as Omit<
    PlatformRuntimeHost,
    'appleTools' | 'commands' | 'appLogs' | 'networkTransports'
  >;
}

// Real iOS simulator lines: `/init` reused the connection `/v4/messages/en_US`
// opened, and CFNetwork logged no URL for it.
const CONNECTION_START =
  '2026-09-09 18:22:27.805 Df app[1:2] [com.apple.network:connection] [C9 EA66F890 Hostname#c6f77afc:3040 tcp, url: http://localhost:3040/v4/messages/en_US, definite] start';
const REUSED_SUMMARY =
  '2026-09-09 18:22:28.167 Df app[1:2] [com.apple.CFNetwork:Summary] Task <2FAEF670>.<2> summary for task success {transaction_duration_ms=1, response_status=200, connection=9, reused=1, request_bytes=236, response_bytes=624}';

test('a keep-alive request reported against its origin does not silence lifecycle guidance', async () => {
  const result = await dumpAppleNetworkTraffic(
    host({
      text: `${[CONNECTION_START, REUSED_SUMMARY].join('\n')}\n`,
      runSimctl: vi.fn(),
    }),
    simulator,
    input({ appLogSnapshot: { state: 'ended', startedAt: 1_000 } }),
    new AbortController().signal,
  );

  if (result.source !== 'app-log') throw new Error('expected app-log result');
  expect(result.notes).toEqual([
    expect.stringContaining('Session app log stream is inactive'),
    expect.stringContaining('reused a keep-alive connection'),
  ]);
  expect(result.notes[1]).toContain('1 listed against the origin');
});

test('a keep-alive request whose connection predates the window keeps the dump from reading empty', async () => {
  const result = await dumpAppleNetworkTraffic(
    host({
      text: `${REUSED_SUMMARY}\n`,
      runSimctl: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 1 })),
    }),
    simulator,
    input({ appLogSnapshot: { state: 'active', startedAt: 1_000 } }),
    new AbortController().signal,
  );

  if (result.source !== 'app-log') throw new Error('expected app-log result');
  expect(result.dump.entries).toEqual([]);
  expect(result.dump.unnamedRequests).toBe(1);
  expect(result.notes).toEqual([
    expect.stringContaining('1 opened before this scan window'),
    expect.stringContaining('No HTTP(s) entries were found'),
  ]);
  expect(result.notes[0]).toContain('does not prove it was not called');
});

test('simulator recovery keeps traffic it saw but could not name', async () => {
  const runSimctl = vi.fn(async () => ({
    stdout: ['Timestamp               Ty Process[PID:TID]', REUSED_SUMMARY].join('\n'),
    stderr: '',
    exitCode: 0,
  }));
  const result = await dumpAppleNetworkTraffic(
    host({ text: '', runSimctl }),
    simulator,
    input({ appLogSnapshot: { state: 'active', startedAt: 1_000 } }),
    new AbortController().signal,
  );

  if (result.source !== 'app-log') throw new Error('expected app-log result');
  expect(result.dump.entries).toEqual([]);
  expect(result.dump.unnamedRequests).toBe(1);
  expect(result.notes).toEqual([
    expect.stringContaining('1 opened before this scan window'),
    expect.stringContaining('No HTTP(s) entries were found'),
  ]);
  expect(result.notes.join(' ')).not.toContain('none looked like HTTP traffic');
});

test('recovery-only traffic that cannot be named is still reported, not called empty', async () => {
  const runSimctl = vi.fn(async () => ({
    stdout: ['Timestamp               Ty Process[PID:TID]', REUSED_SUMMARY].join('\n'),
    stderr: '',
    exitCode: 0,
  }));
  const result = await dumpAppleNetworkTraffic(
    host({ text: '', runSimctl }),
    simulator,
    input({ appLogSnapshot: { state: 'active', startedAt: 1_000 } }),
    new AbortController().signal,
  );

  if (result.source !== 'app-log') throw new Error('expected app-log result');
  expect(result.dump.unnamedRequests).toBe(1);
  expect(result.notes).toEqual([
    expect.stringContaining('1 opened before this scan window'),
    expect.stringContaining('No HTTP(s) entries were found'),
  ]);
  expect(result.notes.join(' ')).not.toContain('none looked like HTTP traffic');
});

test('a response bounded to one entry still reports every unnamed request, without their ids', async () => {
  // Five reused tasks, none resolvable: far more than the requested entry limit.
  const summaries = Array.from({ length: 5 }, (_, index) =>
    REUSED_SUMMARY.replace('Task <2FAEF670>.<2>', `Task <2FAEF670>.<${index + 10}>`),
  );
  const result = await dumpAppleNetworkTraffic(
    host({
      text: `${summaries.join('\n')}\n`,
      runSimctl: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 1 })),
    }),
    simulator,
    input({ maxEntries: 1, appLogSnapshot: { state: 'active', startedAt: 1_000 } }),
    new AbortController().signal,
  );

  if (result.source !== 'app-log') throw new Error('expected app-log result');
  expect(result.dump.entries).toEqual([]);
  expect(result.dump.unnamedRequests).toBe(5);
  // The identities are a reconciliation detail and must not reach the response,
  // where their number is bounded by the scan window rather than by maxEntries.
  expect(result.dump).not.toHaveProperty('unnamedRequestIds');
  expect(result.notes[0]).toContain('5 requests reused a keep-alive connection');
});
