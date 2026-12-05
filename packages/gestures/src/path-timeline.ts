import { AppError } from '@agent-device/kernel/errors';
import type {
  PointerTrajectorySample,
  SinglePointerTrajectory,
} from '@agent-device/contracts/gesture-plan-types';

const PATH_GESTURE_MAX_SAMPLES = 256;

/**
 * Checks an authored path timeline. The Android helper and WebDriver take whole-millisecond offsets,
 * so a fractional offset is refused here instead of failing after dispatch.
 */
export function pathTimeline(
  samples: readonly PointerTrajectorySample[],
  durationMs: number,
): SinglePointerTrajectory['samples'] {
  if (samples.length < 2 || samples.length > PATH_GESTURE_MAX_SAMPLES) {
    throw new AppError(
      'INVALID_ARGS',
      `gesture path requires 2 to ${PATH_GESTURE_MAX_SAMPLES} samples`,
      { sampleCount: samples.length },
    );
  }
  for (const [index, sample] of samples.entries()) {
    const ordered =
      index === 0 ? sample.offsetMs === 0 : sample.offsetMs > samples[index - 1]!.offsetMs;
    if (!ordered || !Number.isInteger(sample.offsetMs)) {
      throw new AppError(
        'INVALID_ARGS',
        'gesture path sample offsets must be whole milliseconds that start at 0 and strictly increase',
        { index, offsetMs: sample.offsetMs },
      );
    }
  }
  if (samples.at(-1)!.offsetMs !== durationMs) {
    throw new AppError('INVALID_ARGS', 'gesture path final sample offset must equal durationMs', {
      durationMs,
      finalOffsetMs: samples.at(-1)!.offsetMs,
    });
  }
  const [first, second, ...rest] = samples;
  return [first!, second!, ...rest];
}
