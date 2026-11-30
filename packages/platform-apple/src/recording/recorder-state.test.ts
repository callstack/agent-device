import { expect, test } from 'vitest';
import {
  nextAppleRecorderState,
  type AppleRecorderEvent,
  type AppleRecorderState,
} from './recorder-state.ts';

function run(events: readonly AppleRecorderEvent[]): AppleRecorderState {
  return events.reduce(nextAppleRecorderState, { phase: 'selecting' } as AppleRecorderState);
}

const fallBack = { type: 'fall-back', reason: 'ios_usb_capture_no_frames' } as const;

test('USB capture that falls back before its first frame records with the runner and keeps the reason', () => {
  expect(
    run([{ type: 'select', recorder: 'usb-capture' }, fallBack, { type: 'first-frame' }]),
  ).toEqual({
    phase: 'recording',
    recorder: 'runner',
    fallbackReason: 'ios_usb_capture_no_frames',
  });
});

test('only a starting USB capture may fall back to the runner', () => {
  const recordingUsb = [
    { type: 'select', recorder: 'usb-capture' },
    { type: 'first-frame' },
  ] as const;
  expect(() => run([...recordingUsb, fallBack])).toThrow(
    'cannot apply fall-back in recording(usb-capture)',
  );
  expect(() => run([{ type: 'select', recorder: 'runner' }, fallBack])).toThrow(
    'cannot apply fall-back in starting(runner)',
  );
  expect(() => run([{ type: 'select', recorder: 'simctl' }, fallBack])).toThrow(
    'cannot apply fall-back in starting(simctl)',
  );
  expect(() => run([{ type: 'select', recorder: 'usb-capture' }, fallBack, fallBack])).toThrow(
    'cannot apply fall-back in starting(runner)',
  );
});

test('a recorder that fails after its first frame is failed, not switched', () => {
  expect(
    run([
      { type: 'select', recorder: 'usb-capture' },
      { type: 'first-frame' },
      { type: 'stop' },
      { type: 'fail', failure: 'iOS USB screen capture exited with code 7' },
    ]),
  ).toEqual({
    phase: 'failed',
    recorder: 'usb-capture',
    failure: 'iOS USB screen capture exited with code 7',
  });
});

test('a retried stop reads the settled recorder again', () => {
  const stopped = run([
    { type: 'select', recorder: 'runner' },
    { type: 'first-frame' },
    { type: 'stop' },
    { type: 'stopped' },
  ]);
  expect(nextAppleRecorderState(stopped, { type: 'stop' })).toBe(stopped);
  expect(() => nextAppleRecorderState(stopped, { type: 'stopped' })).toThrow();
  expect(() => run([{ type: 'select', recorder: 'runner' }, { type: 'stop' }])).toThrow(
    'cannot apply stop in starting(runner)',
  );
});
