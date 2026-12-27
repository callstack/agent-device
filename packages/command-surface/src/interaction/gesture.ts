import { PUBLIC_COMMANDS } from '@agent-device/command-registry/catalog';
import { compactRecord } from '../input-readers.ts';
import type { CliFlags } from '@agent-device/contracts/command';
import { commonInputFromFlags, request } from '../cli-grammar/common.ts';
import type { CliReader, DaemonWriter } from '../cli-grammar/types.ts';
import { readGestureInput } from './metadata.ts';
import { readOptionalInteger } from '@agent-device/contracts/command';
import { gesturePayloadFromPositionals } from '@agent-device/gestures/gesture-normalization';

export const gestureCliReaders = {
  gesture: gestureInputFromCli,
} satisfies Record<string, CliReader>;

export const gestureDaemonWriters = {
  gesture: (input) => {
    const gesture = readGestureInput(input);
    // A fling distance is whole pixels; only a dp request may send a fraction, which the daemon
    // rounds after converting it.
    if (input.coordinateUnit !== 'dp') {
      readOptionalInteger(gesture as Record<string, unknown>, 'distance', { min: 0 });
    }
    return request(PUBLIC_COMMANDS.gesture, [], input, compactRecord(gesture));
  },
} satisfies Record<string, DaemonWriter>;

function gestureInputFromCli(positionals: string[], flags: CliFlags): Record<string, unknown> {
  return {
    ...commonInputFromFlags(flags),
    ...gesturePayloadFromPositionals(positionals, {
      pointerCount: flags.pointerCount,
      holdMs: flags.holdMs,
      count: flags.count,
      pauseMs: flags.pauseMs,
    }),
    // Only a swipe stabilizes by default, so it is the one kind with anything to opt out of.
    ...(positionals[0] === 'swipe' && flags.postGestureStabilization === false
      ? { postGestureStabilization: false }
      : {}),
  };
}
