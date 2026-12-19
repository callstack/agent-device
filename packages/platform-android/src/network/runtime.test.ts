import { expect, test, vi } from 'vitest';
import type { HostCommandRequest } from '@agent-device/contracts/platform-runtime-host';
import type { NetworkDumpInput } from '@agent-device/contracts/network-runtime';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import {
  redactAppLogText,
  resolveAppLogRedactionConfig,
  resolveAppLogRedactionPatterns,
} from '@agent-device/capture-kit/app-log-files';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { dumpAndroidNetworkTraffic } from './runtime.ts';

const device: DeviceInfo = {
  platform: 'android',
  id: 'emulator-5554',
  name: 'Pixel',
  kind: 'emulator',
  target: 'mobile',
  booted: true,
};

test('recovers inactive Android traffic for current and previous package pids before stale entries', async () => {
  const result = await dumpAndroidNetworkTraffic(
    host({
      marker: { status: 'missing' },
      command: (request) => commandResult(request, '222'),
      appLogText: '01-01 00:00:00.000 D/App (99): GET https://stale.example.test status=200',
      logcat: [
        '01-01 00:00:00.000 I/ActivityManager( 100): Start proc 111:com.example.app/u0a1',
        '01-01 00:00:01.000 D/App (111): GET https://previous.example.test status=200',
        '01-01 00:00:02.000 D/App (222): GET https://current.example.test status=201',
      ].join('\n'),
    }),
    device,
    input({ appLogSnapshot: { state: 'ended', startedAt: 1 } }),
    new AbortController().signal,
  );

  expect(result).toMatchObject({
    source: 'app-log',
    backend: 'android',
    dump: {
      entries: [
        { url: 'https://current.example.test' },
        { url: 'https://previous.example.test' },
        { url: 'https://stale.example.test' },
      ],
    },
  });
  if (result.source !== 'app-log') throw new Error('expected app-log result');
  expect(result.notes[0]).toContain('PID set 222, 111');
});

test('detects an active stream still bound to the previous Android pid', async () => {
  const command = vi.fn((request: HostCommandRequest) => commandResult(request, '222'));
  const result = await dumpAndroidNetworkTraffic(
    host({
      marker: {
        status: 'decoded',
        marker: { pid: 42, startTime: 'start', command: 'adb logcat --pid 111' },
      },
      command,
      logcat: '01-01 00:00:02.000 D/App (222): GET https://fresh.example.test status=201',
    }),
    device,
    input({ appLogSnapshot: { state: 'active', startedAt: 1 } }),
    new AbortController().signal,
  );

  if (result.source !== 'app-log') throw new Error('expected app-log result');
  expect(result.notes[0]).toContain('prior Android PID 111');
  expect(command.mock.calls.some(([request]) => request.args.includes('logcat'))).toBe(true);
});

test('keeps canonical traffic when optional logcat recovery fails', async () => {
  const result = await dumpAndroidNetworkTraffic(
    host({
      marker: { status: 'missing' },
      command: (request) => commandResult(request, '222'),
      appLogText: '01-01 00:00:00.000 D/App (222): GET https://canonical.example.test status=200',
      logcat: new Error('adb transport unavailable'),
    }),
    device,
    input({ appLogSnapshot: { state: 'ended', startedAt: 1 } }),
    new AbortController().signal,
  );

  expect(result).toMatchObject({
    source: 'app-log',
    dump: { entries: [{ url: 'https://canonical.example.test', status: 200 }] },
  });
});

// A synthetic harmless marker, spelled with a JSON escape: the configured rule cannot match the
// log spelling, but the value JSON decoding yields matches it.
const DECODED_ANDROID_LINE = String.raw`01-01 00:00:00.000 D/App (222): {"method":"GET","url":"https://api.example.test/v1/items?token\u003dSYNTHANDROIDMARKER","statusCode":200}`;

test('the live window redacts a secret that only matches after JSON decoding', async () => {
  const result = await dumpAndroidNetworkTraffic(
    host({
      marker: { status: 'missing' },
      command: (request) => commandResult(request, '222'),
      env: { AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: String.raw`token=\w+` },
      appLogText: DECODED_ANDROID_LINE,
      logcat: '',
    }),
    device,
    input({ appLogSnapshot: { state: 'ended', startedAt: 1 } }),
    new AbortController().signal,
  );

  if (result.source !== 'app-log') throw new Error('expected app-log result');
  expect(result.dump.entries).toHaveLength(1);
  // The rule replaces its whole match in the decoded URL; the raw line carries the same redaction.
  expect(result.dump.entries[0]?.url).toBe('https://api.example.test/v1/items?[REDACTED]');
  expect(JSON.stringify(result)).not.toContain('SYNTHANDROIDMARKER');
});

// Synthetic harmless markers. The first rule consumes the newline that terminates a complete
// line; the second holds no terminator. The scan matches each physical record on its own — the
// complete line with its terminator, the final fragment without — so a terminator-consuming rule
// matches where the live log matches it, and no request glues onto its neighbor.
test('recovered logcat keeps line terminators so rules see complete lines and the fragment', async () => {
  const result = await dumpAndroidNetworkTraffic(
    host({
      marker: { status: 'missing' },
      command: (request) => commandResult(request, '222'),
      env: { AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: String.raw`SYNTHNL\n,SYNTHNLFRAG` },
      appLogText: '',
      logcat: [
        '01-01 00:00:00.000 I/ActivityManager( 100): Start proc 222:com.example.app/u0a1',
        '01-01 00:00:01.000 D/App (222): GET https://api.example.test/items status=200 body: SYNTHNL',
        '01-01 00:00:02.000 D/App (222): GET https://api.example.test/frag status=200 body: SYNTHNLFRAG',
        '01-01 00:00:03.000 D/Other( 333): GET https://other.example.test/ status=200',
      ].join('\n'),
    }),
    device,
    input({ appLogSnapshot: { state: 'ended', startedAt: 1 } }),
    new AbortController().signal,
  );

  if (result.source !== 'app-log') throw new Error('expected app-log result');
  const shown = JSON.stringify(result);
  // The newline-consuming rule met the complete line's terminator and the fragment rule met the
  // unterminated fragment; neither marker survives, and the unscoped PID never entered the scan.
  expect(shown).not.toContain('SYNTHNL');
  expect(shown).not.toContain('other.example.test');
  expect(result.notes.join(' ')).toContain('PID set 222');
  expect(result.dump.entries.some((entry) => entry.url === 'https://api.example.test/items')).toBe(
    true,
  );
});

// Synthetic harmless markers: the escaped spelling defeats a literal reading, so the two rules
// cover one decoded value only through the escape layers. A sequential pre-replacement in the
// recovery window would consume part of the value and the second rule could no longer match; the
// scan instead collects one mask set per physical record, and each request keeps its own line.
test('recovered logcat covers an escaped overlapping value without gluing requests', async () => {
  const result = await dumpAndroidNetworkTraffic(
    host({
      marker: { status: 'missing' },
      command: (request) => commandResult(request, '222'),
      env: { AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: 'PREFIX,PREFIXPRIVATE' },
      appLogText: '',
      logcat: [
        '01-01 00:00:00.000 I/ActivityManager( 100): Start proc 222:com.example.app/u0a1',
        String.raw`01-01 00:00:01.000 D/App (222): GET https://api.example.test/items status=200 body: PREFIX\u0050RIVATE`,
        '01-01 00:00:02.000 D/App (222): GET https://api.example.test/frag status=200',
      ].join('\n'),
    }),
    device,
    input({ appLogSnapshot: { state: 'ended', startedAt: 1 }, include: 'all' }),
    new AbortController().signal,
  );

  if (result.source !== 'app-log') throw new Error('expected app-log result');
  const shown = JSON.stringify(result);
  // Both rules met the escaped value through one mask set; the whole value hides. The raw
  // spelling `\u0050RIVATE` never contains the literal PRIVATE, so the residue and the decoded
  // field are what prove the coverage.
  expect(shown).not.toContain('PREFIX');
  expect(shown).not.toContain('RIVATE');
  const items = result.dump.entries.find((entry) => entry.url === 'https://api.example.test/items');
  expect(items?.requestBody).toBe('[REDACTED]');
  // Both requests are separate entries: the in-scope unterminated final line is its own entry,
  // newest first, and no redaction glued one request onto the other.
  expect(result.dump.entries.map((entry) => entry.url)).toEqual([
    'https://api.example.test/frag',
    'https://api.example.test/items',
  ]);
});

test('a request seen in both windows merges once on its original line identity', async () => {
  const shared = '01-01 00:00:01.000 D/App (222): GET https://api.example.test/items status=200';
  const result = await dumpAndroidNetworkTraffic(
    host({
      marker: { status: 'missing' },
      command: (request) => commandResult(request, '222'),
      env: { AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: 'status=200' },
      appLogText: shared,
      logcat: [
        '01-01 00:00:00.000 I/ActivityManager( 100): Start proc 222:com.example.app/u0a1',
        shared,
      ].join('\n'),
    }),
    device,
    input({ appLogSnapshot: { state: 'ended', startedAt: 1 } }),
    new AbortController().signal,
  );

  if (result.source !== 'app-log') throw new Error('expected app-log result');
  // The rule redacts the shared line in both windows, yet exact source matching comes first:
  // both windows digest their own original line, so the shared request stays one entry.
  expect(
    result.dump.entries.filter((entry) => entry.url === 'https://api.example.test/items'),
  ).toHaveLength(1);
});

// The live window's text was already redacted by the writer when it reached the app log, while
// the recovered history keeps its original text. The same request then has different source
// lines in the two windows, and exact source matching cannot meet them: the merge matches the
// masked live line to the history's rendering of the same request, one meeting per rendered
// identity, so the request stays one entry without either window exposing the original.
test('a masked live line merges with the original history request it renders alike', async () => {
  const original =
    '01-01 00:00:01.000 D/App (222): GET https://api.example.test/items status=200 body: SYNTHMERGE';
  const liveText = redactAppLogText(
    original,
    resolveAppLogRedactionPatterns({ AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: String.raw`SYNTH\w+` }),
  );
  const result = await dumpAndroidNetworkTraffic(
    host({
      marker: { status: 'missing' },
      command: (request) => commandResult(request, '222'),
      env: { AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: String.raw`SYNTH\w+` },
      appLogText: liveText,
      logcat: [
        '01-01 00:00:00.000 I/ActivityManager( 100): Start proc 222:com.example.app/u0a1',
        original,
      ].join('\n'),
    }),
    device,
    input({ appLogSnapshot: { state: 'ended', startedAt: 1 } }),
    new AbortController().signal,
  );

  if (result.source !== 'app-log') throw new Error('expected app-log result');
  expect(result.dump.entries).toHaveLength(1);
  expect(result.dump.entries[0]?.url).toBe('https://api.example.test/items');
  expect(JSON.stringify(result)).not.toContain('SYNTHMERGE');
});

// Two distinct original requests render alike once their secrets are masked. The masked live
// line meets only one of them — one-for-one — and both source requests stay distinct.
test('one masked live line merges once while two alike-rendered originals stay distinct', async () => {
  const first =
    '01-01 00:00:01.000 D/App (222): GET https://api.example.test/items status=200 body: SYNTHAAA';
  const second =
    '01-01 00:00:01.000 D/App (222): GET https://api.example.test/items status=200 body: SYNTHBBB';
  const liveText = redactAppLogText(
    first,
    resolveAppLogRedactionPatterns({ AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: String.raw`SYNTH\w+` }),
  );
  const result = await dumpAndroidNetworkTraffic(
    host({
      marker: { status: 'missing' },
      command: (request) => commandResult(request, '222'),
      env: { AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: String.raw`SYNTH\w+` },
      appLogText: liveText,
      logcat: [
        '01-01 00:00:00.000 I/ActivityManager( 100): Start proc 222:com.example.app/u0a1',
        first,
        second,
      ].join('\n'),
    }),
    device,
    input({ appLogSnapshot: { state: 'ended', startedAt: 1 } }),
    new AbortController().signal,
  );

  if (result.source !== 'app-log') throw new Error('expected app-log result');
  // The masked live line met one original; the two source requests remain two entries.
  expect(result.dump.entries).toHaveLength(2);
  expect(result.dump.entries.every((entry) => entry.url === 'https://api.example.test/items')).toBe(
    true,
  );
  expect(JSON.stringify(result)).not.toContain('SYNTH');
});

// The live window holds both the original line and its masked rendering of the same request,
// and the recovery holds the original. The exact match reserves the pairing: the masked row
// cannot also consume it, whatever order the rows arrive in, so both stay entries.
test('an exact match reserves its rendering so the masked row stays distinct', async () => {
  const original =
    '01-01 00:00:01.000 D/App (222): GET https://api.example.test/items status=200 body: SYNTHAAA';
  const masked =
    '01-01 00:00:01.000 D/App (222): GET https://api.example.test/items status=200 body: [REDACTED]';
  for (const liveText of [`${original}\n${masked}`, `${masked}\n${original}`]) {
    const result = await dumpAndroidNetworkTraffic(
      host({
        marker: { status: 'missing' },
        command: (request) => commandResult(request, '222'),
        env: { AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: String.raw`SYNTH\w+` },
        appLogText: liveText,
        logcat: [
          '01-01 00:00:00.000 I/ActivityManager( 100): Start proc 222:com.example.app/u0a1',
          original,
        ].join('\n'),
      }),
      device,
      input({ appLogSnapshot: { state: 'ended', startedAt: 1 } }),
      new AbortController().signal,
    );

    if (result.source !== 'app-log') throw new Error('expected app-log result');
    expect(result.dump.entries).toHaveLength(2);
    expect(JSON.stringify(result)).not.toContain('SYNTHAAA');
  }
});

// The rendering credits belong to the recovery rows alone: the live window's original and its
// already-masked rendering are two rows of one window, and neither spends a credit on the other,
// whatever order they arrive in.
test('secondary rows spend no rendering credit on each other', async () => {
  const original =
    '01-01 00:00:01.000 D/App (222): GET https://api.example.test/items status=200 body: SYNTHAAA';
  const masked =
    '01-01 00:00:01.000 D/App (222): GET https://api.example.test/items status=200 body: [REDACTED]';
  const unrelated =
    '01-01 00:00:00.500 D/App (222): GET https://api.example.test/unrelated status=200';
  for (const liveText of [`${original}\n${masked}`, `${masked}\n${original}`]) {
    const result = await dumpAndroidNetworkTraffic(
      host({
        marker: { status: 'missing' },
        command: (request) => commandResult(request, '222'),
        env: { AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: String.raw`SYNTH\w+` },
        appLogText: liveText,
        logcat: [
          '01-01 00:00:00.000 I/ActivityManager( 100): Start proc 222:com.example.app/u0a1',
          unrelated,
        ].join('\n'),
      }),
      device,
      input({ appLogSnapshot: { state: 'ended', startedAt: 1 } }),
      new AbortController().signal,
    );

    if (result.source !== 'app-log') throw new Error('expected app-log result');
    // The unrelated recovery row plus the live original and its masked rendering: three
    // distinct source rows in both orders.
    expect(result.dump.entries).toHaveLength(3);
    expect(JSON.stringify(result)).not.toContain('SYNTHAAA');
  }
});

// The live writer's masked rows can carry a carriage return or padding; the source digest reads
// the source normalized like the display, so the masked row still meets the history's rendering
// of the same request instead of failing the comparison.
test('an already-masked live row merges through CRLF and padded spacing', async () => {
  const history =
    '01-01 00:00:01.000 D/App (222): GET https://api.example.test/items status=200 body: SYNTHMERGE';
  const masked = history.replace('SYNTHMERGE', '[REDACTED]');
  for (const liveLine of [`${masked}\r`, `${masked}   `]) {
    const result = await dumpAndroidNetworkTraffic(
      host({
        marker: { status: 'missing' },
        command: (request) => commandResult(request, '222'),
        env: { AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: 'SYNTHMERGE' },
        appLogText: `${liveLine}\n`,
        logcat: [
          '01-01 00:00:00.000 I/ActivityManager( 100): Start proc 222:com.example.app/u0a1',
          history,
        ].join('\n'),
      }),
      device,
      input({ appLogSnapshot: { state: 'ended', startedAt: 1 } }),
      new AbortController().signal,
    );

    if (result.source !== 'app-log') throw new Error('expected app-log result');
    expect(result.dump.entries).toHaveLength(1);
    expect(result.dump.entries[0]?.url).toBe('https://api.example.test/items');
    expect(JSON.stringify(result)).not.toContain('SYNTHMERGE');
  }
});

// The normalization holds when the configured rule matches nothing in the window: identical
// source rows still meet exactly through the carriage return, and the scan is otherwise as it
// was before any rule ran.
test('unrelated rules keep exact precedence through a carriage return', async () => {
  const shared = '01-01 00:00:01.000 D/App (222): GET https://api.example.test/items status=200';
  const result = await dumpAndroidNetworkTraffic(
    host({
      marker: { status: 'missing' },
      command: (request) => commandResult(request, '222'),
      env: { AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: 'NOMATCHMARKER' },
      appLogText: `${shared}\r\n`,
      logcat: [
        '01-01 00:00:00.000 I/ActivityManager( 100): Start proc 222:com.example.app/u0a1',
        shared,
      ].join('\n'),
    }),
    device,
    input({ appLogSnapshot: { state: 'ended', startedAt: 1 } }),
    new AbortController().signal,
  );

  if (result.source !== 'app-log') throw new Error('expected app-log result');
  // The CRLF live row meets the recovery's identical source row exactly; one entry.
  expect(result.dump.entries).toHaveLength(1);
});

// The scan budget counts physical records: a trailing newline's empty split segment is an
// artifact of the split, not a line, and it must not push the first record out of the window.
test('the scan budget keeps the first record when history ends with a newline', async () => {
  const httpLine = '01-01 00:00:00.000 D/App (222): GET https://api.example.test/first status=200';
  const fillers = Array.from(
    { length: 99 },
    (_, index) => `01-01 00:00:01.${String(index).padStart(3, '0')} D/App (222): filler ${index}`,
  );
  const result = await dumpAndroidNetworkTraffic(
    host({
      marker: { status: 'missing' },
      command: (request) => commandResult(request, '222'),
      logcat: `${[httpLine, ...fillers].join('\n')}\n`,
    }),
    device,
    input({ maxScanLines: 100, appLogSnapshot: { state: 'ended', startedAt: 1 } }),
    new AbortController().signal,
  );

  if (result.source !== 'app-log') throw new Error('expected app-log result');
  expect(result.dump.scannedLines).toBe(100);
  expect(result.dump.entries.map((entry) => entry.url)).toEqual(['https://api.example.test/first']);
});

// The enrichment reads its neighbors through the sanitized lines, so a masked packet id cannot
// return through a nearby original line.
test('recovery enrichment does not restore a masked packet id from neighbor lines', async () => {
  const result = await dumpAndroidNetworkTraffic(
    host({
      marker: { status: 'missing' },
      command: (request) => commandResult(request, '222'),
      env: { AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: 'packet id 12345' },
      appLogText: '',
      logcat: [
        '01-01 00:00:00.000 I/ActivityManager( 100): Start proc 222:com.example.app/u0a1',
        '01-01 00:00:01.000 D/App (222): GET https://api.example.test/items status=200',
        '01-01 00:00:01.500 D/App (222): packet id 12345 received',
      ].join('\n'),
    }),
    device,
    input({ appLogSnapshot: { state: 'ended', startedAt: 1 } }),
    new AbortController().signal,
  );

  if (result.source !== 'app-log') throw new Error('expected app-log result');
  const entry = result.dump.entries.find(
    (candidate) => candidate.url === 'https://api.example.test/items',
  );
  // The masked metadata stays missing wherever the rules hid the packet id.
  expect(entry?.packetId).toBeUndefined();
  expect(JSON.stringify(result)).not.toContain('12345');
});

// A rule consuming the newline after a packet id: the record carries its terminator when the
// rules meet it, so the mask covers the id and its terminator, and the enrichment — reading the
// same sanitized records the projection shows — cannot restore the id from the line beneath.
test('a newline-consuming rule hides a packet id the enrichment would otherwise restore', async () => {
  const result = await dumpAndroidNetworkTraffic(
    host({
      marker: { status: 'missing' },
      command: (request) => commandResult(request, '222'),
      env: { AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: String.raw`packet id 12345\n` },
      appLogText: '',
      logcat: [
        '01-01 00:00:00.000 I/ActivityManager( 100): Start proc 222:com.example.app/u0a1',
        '01-01 00:00:01.000 D/App (222): GET https://api.example.test/items status=200',
        '01-01 00:00:01.500 D/App (222): packet id 12345',
        '01-01 00:00:02.000 D/App (222): GET https://api.example.test/frag status=200',
      ].join('\n'),
    }),
    device,
    input({ appLogSnapshot: { state: 'ended', startedAt: 1 } }),
    new AbortController().signal,
  );

  if (result.source !== 'app-log') throw new Error('expected app-log result');
  const entry = result.dump.entries.find(
    (candidate) => candidate.url === 'https://api.example.test/items',
  );
  // The packet line's record met the rule with its terminator; the id stays masked.
  expect(entry?.packetId).toBeUndefined();
  expect(JSON.stringify(result)).not.toContain('12345');
});

test('an invalid redaction pattern disables the scan before any device query runs', async () => {
  const command = vi.fn((request: HostCommandRequest) => commandResult(request, '222'));
  const readProcessMarker = vi.fn(async () => ({
    status: 'decoded' as const,
    marker: { pid: 42, startTime: 'start', command: 'adb logcat --pid 111' },
  }));
  const result = await dumpAndroidNetworkTraffic(
    host({
      marker: { status: 'missing' },
      command,
      readProcessMarker,
      env: { AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: '(' },
      appLogText: DECODED_ANDROID_LINE,
      logcat: '',
    }),
    device,
    // An active tracked stream is the path that would otherwise query the pid before refusing.
    input({ appLogSnapshot: { state: 'active', startedAt: 1 } }),
    new AbortController().signal,
  );

  if (result.source !== 'app-log') throw new Error('expected app-log result');
  expect(result.dump.entries).toEqual([]);
  // The scan was disabled before any window was read: no marker read, no pid query, no logcat.
  expect(result.dump.scannedLines).toBe(0);
  expect(result.dump.matchedLines).toBe(0);
  expect(readProcessMarker).not.toHaveBeenCalled();
  expect(command).not.toHaveBeenCalled();
  expect(JSON.stringify(result)).not.toContain('SYNTHANDROIDMARKER');
  expect(result.notes).toContainEqual(expect.stringContaining('could not compile'));
  expect(result.notes.some((note) => note.includes('No HTTP(s) entries'))).toBe(false);
});

test('an invalid redaction pattern disables the recovery window without reading it', async () => {
  const command = vi.fn((request: HostCommandRequest) => commandResult(request, '222'));
  const readProcessMarker = vi.fn(async () => ({ status: 'missing' as const }));
  const result = await dumpAndroidNetworkTraffic(
    host({
      marker: { status: 'missing' },
      command,
      readProcessMarker,
      env: { AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: '(' },
      logcat: [
        '01-01 00:00:00.000 I/ActivityManager( 100): Start proc 222:com.example.app/u0a1',
        '01-01 00:00:01.000 D/App (222): GET https://api.example.test/v1/items status=200',
      ].join('\n'),
    }),
    device,
    input({ appLogSnapshot: { state: 'ended', startedAt: 1 } }),
    new AbortController().signal,
  );

  if (result.source !== 'app-log') throw new Error('expected app-log result');
  // The live window is empty, so only the disabled scan explains the empty dump.
  expect(result.dump.entries).toEqual([]);
  expect(readProcessMarker).not.toHaveBeenCalled();
  expect(command).not.toHaveBeenCalled();
  expect(result.notes).toContainEqual(expect.stringContaining('could not compile'));
  expect(result.notes.join(' ')).not.toContain('Recovered');
});

test('preserves the exact request cancellation reason during optional recovery', async () => {
  const controller = new AbortController();
  const reason = new Error('request cancelled');
  controller.abort(reason);

  await expect(
    dumpAndroidNetworkTraffic(
      host({
        marker: { status: 'missing' },
        command: (request) => commandResult(request, '222'),
        logcat: new Error('transport error after cancellation'),
      }),
      device,
      input({ appLogSnapshot: { state: 'ended', startedAt: 1 } }),
      controller.signal,
    ),
  ).rejects.toBe(reason);
});

function input(overrides: Partial<NetworkDumpInput> = {}): NetworkDumpInput {
  return {
    sessionId: 'one',
    lifetimeId: 'lifetime-1',
    appBundleId: 'com.example.app',
    maxEntries: 25,
    include: 'summary',
    maxPayloadChars: 2048,
    maxScanLines: 4000,
    ...overrides,
  };
}

function host(options: {
  marker: Awaited<ReturnType<PlatformRuntimeHost['appLogs']['readProcessMarker']>>;
  command(request: HostCommandRequest): { stdout: string; stderr: string; exitCode: number };
  appLogText?: string;
  logcat: string | Error;
  env?: NodeJS.ProcessEnv;
  readProcessMarker?: PlatformRuntimeHost['appLogs']['readProcessMarker'];
}): PlatformRuntimeHost {
  return {
    ...unusedAppLogHost(),
    hostEnvironment: { env: options.env ?? {}, cwd: '/tmp' },
    networkScanRedaction: resolveAppLogRedactionConfig(options.env ?? {}),
    commands: {
      which: async () => undefined,
      run: async (request) => {
        if (!request.args.includes('logcat')) return options.command(request);
        options.command(request);
        if (options.logcat instanceof Error) throw options.logcat;
        return { stdout: options.logcat, stderr: '', exitCode: 0 };
      },
    },
    appleTools: {
      isXcrunAvailable: async () => false,
      run: async () => {
        throw new Error('unused');
      },
    },
    appLogs: {
      readRecent: async () => ({
        path: '/sessions/one/app.log',
        exists: options.appLogText !== undefined,
        text: options.appLogText ?? '',
        skippedLines: 0,
      }),
      readProcessMarker: options.readProcessMarker ?? (async () => options.marker),
    },
    networkTransports: { resolve: async () => ({ mode: 'local' }) },
  };
}

function commandResult(request: HostCommandRequest, pid: string) {
  return request.args.includes('pidof')
    ? { stdout: `${pid}\n`, stderr: '', exitCode: 0 }
    : { stdout: '', stderr: '', exitCode: 0 };
}

function unusedAppLogHost(): Omit<
  PlatformRuntimeHost,
  'appleTools' | 'commands' | 'appLogs' | 'networkTransports'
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
