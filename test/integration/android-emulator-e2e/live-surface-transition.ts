import assert from 'node:assert/strict';
import fs from 'node:fs';

import { capturePng as defaultPngCapture, filesDiffer } from './live-assertions.ts';
import type { LiveContext } from './live-harness.ts';
import type { RunStepOptions } from '../live-device-e2e/runtime.ts';

// One launcher capture took 6.7 s on a hosted emulator, and 8.0 s behind an abandoned one: a
// timed-out CLI does not cancel the capture its daemon already runs. The per-attempt cap holds
// twice that, and the wait holds two capped attempts, so one slow capture cannot use it up.
const SURFACE_CAPTURE_TIMEOUT_MS = 15_000;
const SURFACE_TRANSITION_TIMEOUT_MS = 2 * SURFACE_CAPTURE_TIMEOUT_MS;
const SURFACE_TRANSITION_POLL_MS = 250;

/** A PNG capture step: `screenshot <outputPath> --scale 0.5` with harness step options. */
export type PngCapture = (
  context: LiveContext,
  step: string,
  outputPath: string,
  options: RunStepOptions,
) => Promise<void>;

/**
 * One screenshot attempt of a surface wait. Writes the observed image to `outputPath`.
 * `remainingMs` is the wait's remaining deadline when the attempt starts, so a capture can be
 * bounded to it instead of overrunning the wait.
 */
export type SurfaceCapture = (
  outputPath: string,
  attempt: number,
  remainingMs: number,
) => Promise<void>;

export type SurfaceTransitionOptions = {
  /**
   * Injects one attempt. Tests that inject `capture` bypass the default capture and therefore
   * do not observe its timeout forwarding.
   */
  capture?: SurfaceCapture;
  /**
   * The PNG capture the default attempts run through. Scenarios pass the capture bound to their
   * harness so the default capture's `timeoutMs` reaches the CLI runner of that harness.
   */
  capturePng?: PngCapture;
};

/**
 * Waits until a fresh screenshot differs from the baseline surface, keeping the final observed
 * image at `outputPath`. System navigation (Home, Recents) is dispatched before the new surface
 * has drawn, so a single capture right after the command can still show the previous surface.
 * The wait fails at the deadline if navigation never produced the change.
 */
export async function waitForSurfaceChange(
  context: LiveContext,
  baselinePath: string,
  outputPath: string,
  captureStep: string,
  failure: string,
  options: SurfaceTransitionOptions = {},
): Promise<void> {
  await pollSurface(context, outputPath, captureStep, failure, options, (attempt) =>
    filesDiffer(baselinePath, outputPath)
      ? undefined
      : `capture ${attempt} still matched ${baselinePath}`,
  );
}

/**
 * Waits until two consecutive screenshots are identical, keeping the last one at `outputPath`. An
 * Android window animation moves the window surface, not the accessibility bounds, so the tree
 * already shows a sliding dialog at rest; only pixels observe the end of the slide.
 */
export async function waitForStillSurface(
  context: LiveContext,
  outputPath: string,
  captureStep: string,
  failure: string,
  options: SurfaceTransitionOptions = {},
): Promise<void> {
  const previousPath = `${outputPath}.previous.png`;
  fs.rmSync(previousPath, { force: true });
  await pollSurface(context, outputPath, captureStep, failure, options, (attempt) => {
    if (fs.existsSync(previousPath) && !filesDiffer(previousPath, outputPath)) return undefined;
    fs.copyFileSync(outputPath, previousPath);
    return attempt === 1
      ? 'capture 1 has no earlier capture to match'
      : `capture ${attempt} still differed from capture ${attempt - 1}`;
  });
}

/**
 * Captures until `miss` accepts a capture by returning undefined, or fails at the deadline with the
 * last observation. Each attempt removes and overwrites `outputPath`, so the file always holds the
 * last observed image and a failed capture cannot leave a stale one behind. The default capture is
 * bounded by the remaining deadline (capped per attempt), and a capture that resolves after the
 * deadline is rejected as a late observation.
 */
async function pollSurface(
  context: LiveContext,
  outputPath: string,
  captureStep: string,
  failure: string,
  options: SurfaceTransitionOptions,
  miss: (attempt: number) => string | undefined,
): Promise<void> {
  const capturePng = options.capturePng ?? defaultPngCapture;
  const capture = options.capture ?? defaultCapture(capturePng, context, captureStep);
  const deadline = Date.now() + SURFACE_TRANSITION_TIMEOUT_MS;
  let lastObservation = 'no capture finished';
  let attempt = 0;
  for (
    let remaining = SURFACE_TRANSITION_TIMEOUT_MS;
    remaining > 0;
    remaining = deadline - Date.now()
  ) {
    attempt += 1;
    fs.rmSync(outputPath, { force: true });
    try {
      await capture(outputPath, attempt, remaining);
      const observation =
        Date.now() >= deadline ? `capture ${attempt} resolved after the deadline` : miss(attempt);
      if (observation === undefined) return;
      lastObservation = observation;
    } catch (error) {
      lastObservation = `capture ${attempt} failed: ${describeCaptureError(error)}`;
    }
    const pause = Math.min(SURFACE_TRANSITION_POLL_MS, deadline - Date.now());
    if (pause > 0) await new Promise((resolve) => setTimeout(resolve, pause));
  }
  assert.fail(`${failure} within ${SURFACE_TRANSITION_TIMEOUT_MS}ms (${lastObservation})`);
}

function describeCaptureError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function defaultCapture(
  capturePng: PngCapture,
  context: LiveContext,
  captureStep: string,
): SurfaceCapture {
  return (output, attempt, remainingMs) =>
    capturePng(context, `${captureStep} (attempt ${attempt})`, output, {
      // The wait owns the miss policy: a failed attempt is retried under the deadline and only
      // the deadline verdict reports it, so per-attempt failure evidence stays deferred.
      allowFailure: true,
      timeoutMs: Math.min(remainingMs, SURFACE_CAPTURE_TIMEOUT_MS),
    });
}
