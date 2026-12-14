import { expect, test } from 'vitest';
import { parseAppLogLine } from './app-log-entry.ts';

// Lines captured from `logs start` on an iOS 27.2 simulator and an Android 17 emulator.

test('reads an iOS unified-log line with its subsystem', () => {
  const text =
    '2026-11-30 17:21:24.107 E  e2eBenchmark[34822:bdb6b4] [com.apple.coreanimation:API] cannot add handler to 0 from 0 - dropping';
  expect(parseAppLogLine({ text })).toEqual({
    kind: 'log',
    raw: text,
    timestamp: '2026-11-30 17:21:24.107',
    level: 'error',
    nativeLevel: 'E',
    process: 'e2eBenchmark',
    pid: 34822,
    source: 'com.apple.coreanimation:API',
    message: 'cannot add handler to 0 from 0 - dropping',
  });
});

test('reads an iOS line that names a sender image and no subsystem', () => {
  const text =
    '2026-11-30 17:21:23.779 A  e2eBenchmark[34822:bdb83b] (libsystem_trace.dylib) Activity for state dumps';
  expect(parseAppLogLine({ text })).toEqual({
    kind: 'log',
    raw: text,
    timestamp: '2026-11-30 17:21:23.779',
    level: 'info',
    nativeLevel: 'A',
    process: 'e2eBenchmark',
    pid: 34822,
    message: 'Activity for state dumps',
  });
});

test.each([
  { rest: '(retry 1) connecting', message: '(retry 1) connecting' },
  // Single-token parenthesized prefixes share compact output's `(SenderImage)` grammar (`raw` keeps it).
  { rest: '(retry) connecting', message: 'connecting' },
  { rest: '[Auth] token refreshed', message: '[Auth] token refreshed' },
  { rest: '[Error: connection refused]', message: '[Error: connection refused]' },
  { rest: '[com.example:ui] first\rsecond', source: 'com.example:ui', message: 'first\rsecond' },
  { rest: '(Foundation) [Redux] dispatched', message: '[Redux] dispatched' },
  { rest: '[com.apple.UIKit:Assert]', source: 'com.apple.UIKit:Assert', message: '' },
])(
  'keeps an iOS message that opens with its own bracket or parenthesis: $rest',
  ({ rest, ...expected }) => {
    const entry = parseAppLogLine({
      text: `2026-11-30 17:21:24.107 Df e2eBenchmark[34822:bdb6b4] ${rest}`,
    });
    expect({ source: entry.source, message: entry.message }).toEqual({
      source: undefined,
      ...expected,
    });
  },
);

test.each([
  {
    text: '11-30 17:22:12.286 W/SoLoader( 2234): Initializing SoLoader: 0',
    expected: { level: 'warning', nativeLevel: 'W', source: 'SoLoader' },
    message: 'Initializing SoLoader: 0',
  },
  {
    text: '11-30 17:22:11.897 I/Zygote  ( 2234): Process 2234 created for dev.e2e.benchmark',
    expected: { level: 'info', nativeLevel: 'I', source: 'Zygote' },
    message: 'Process 2234 created for dev.e2e.benchmark',
  },
])('reads the Android logcat line for tag $expected.source', ({ text, expected, message }) => {
  expect(parseAppLogLine({ text })).toEqual({
    kind: 'log',
    raw: text,
    timestamp: text.slice(0, 18),
    ...expected,
    pid: 2234,
    message,
  });
});

test('reads a logs mark line as its own kind', () => {
  const text = '[agent-device][mark][2026-11-30T16:21:30.000Z] before submit';
  expect(parseAppLogLine({ text })).toEqual({
    kind: 'mark',
    raw: text,
    timestamp: '2026-11-30T16:21:30.000Z',
    message: 'before submit',
  });
});

test.each([
  'Timestamp               Ty Process[PID:TID]',
  '--------- beginning of main',
  '    at com.facebook.react.bridge.JavaMethodWrapper.invoke(JavaMethodWrapper.java:372)',
])('keeps a line in no known format as raw: %s', (text) => {
  expect(parseAppLogLine({ text, clipped: true })).toEqual({
    kind: 'raw',
    raw: text,
    clipped: true,
  });
});
