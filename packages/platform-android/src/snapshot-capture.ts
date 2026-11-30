import { AppError } from '@agent-device/kernel/errors';
import { stampSnapshotIdentity } from '@agent-device/contracts/snapshot-producers';
import {
  attachSnapshotClickabilityEvidence,
  attachSnapshotOcclusionContextEvidence,
  attachSnapshotScreenReaderOrderEvidence,
  type AndroidSnapshotBackendMetadata,
  type SnapshotClickabilityEvidence,
  type SnapshotOcclusionContextEvidence,
  type SnapshotScreenReaderOrderSource,
} from '@agent-device/contracts/capture';
import type {
  RawSnapshotNode,
  SnapshotKeyboardBandFact,
  SnapshotQualityVerdict,
  SnapshotQualityNote,
  SnapshotViewportSize,
} from '@agent-device/kernel/snapshot';
import type { SnapshotBackend } from '@agent-device/contracts/snapshot-model';
import { snapshotViewportSizeFrom } from '@agent-device/kernel/rect';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { runtimeSlot } from '@agent-device/host-kit/runtime-slots';
import type { AndroidSnapshotHelperMetadata } from './snapshot-helper-types.ts';
import type { AndroidSnapshotAnalysis } from './ui-hierarchy.ts';

const androidCaptureEvidence = Symbol('androidSnapshotCaptureEvidence');

type AndroidCaptureEvidence = Readonly<{
  clickability: Extract<SnapshotClickabilityEvidence, { provider: 'android-helper' }>;
  occlusionContext?: SnapshotOcclusionContextEvidence;
  screenReaderOrder?: SnapshotScreenReaderOrderSource;
}>;

type AndroidSnapshotCaptureData = Readonly<{
  nodes: RawSnapshotNode[];
  truncated?: boolean;
  analysis: AndroidSnapshotAnalysis;
  androidSnapshot: AndroidSnapshotBackendMetadata;
  quality?: SnapshotQualityVerdict;
  qualityNotes?: SnapshotQualityNote[];
  /** The input method window the helper captured, if any (see `androidSnapshotKeyboardFromTree`). */
  keyboard?: SnapshotKeyboardBandFact;
  /**
   * The screen the captured bounds are measured in (#3182): the helper's own display read, so a
   * capture of an empty screen still reports it. Derived, never stored, so this carrier cannot drift
   * from the `displayWidth`/`displayHeight` pair it came from.
   */
  viewport?: SnapshotViewportSize;
}>;

/** Opaque acquisition envelope: exact Android facts cannot be detached from the captured nodes. */
export type AndroidSnapshotCapture = AndroidSnapshotCaptureData & {
  readonly [androidCaptureEvidence]: AndroidCaptureEvidence;
};

export type AndroidSnapshotPublicationInput = AndroidSnapshotCaptureData & {
  backend: Extract<SnapshotBackend, 'android'>;
  producer: 'android-uiautomator';
};

export function createAndroidSnapshotCapture(
  data: AndroidSnapshotCaptureData,
  evidence: AndroidCaptureEvidence,
): AndroidSnapshotCapture {
  Object.defineProperty(data, androidCaptureEvidence, { value: evidence });
  return data as AndroidSnapshotCapture;
}

/**
 * The one place Android's published viewport is built: from the display pair the helper transport
 * carries (#3182), through the shared guard, so a zero the platform answered with never becomes a
 * viewport a reader trusts. The pair lives only on the helper's own metadata; the backend metadata
 * the response publishes keeps the converted fact instead of a second copy of the raw read.
 */
export function androidSnapshotViewportFromHelperMetadata(
  metadata: AndroidSnapshotHelperMetadata,
): SnapshotViewportSize | undefined {
  return snapshotViewportSizeFrom({
    x: 0,
    y: 0,
    width: metadata.displayWidth ?? Number.NaN,
    height: metadata.displayHeight ?? Number.NaN,
  });
}

/** The sole adapter from Android acquisition into daemon snapshot publication. */
/**
 * A truncated or sparse capture can miss nodes that are on screen, so it cannot show that a node
 * is absent. A failed presentation resolves as an empty capture that is both.
 */
export function requireCompleteAndroidSnapshotCapture(capture: AndroidSnapshotCapture): void {
  if (capture.truncated !== true && capture.quality?.state !== 'sparse') return;
  throw new AppError('COMMAND_FAILED', 'Android snapshot capture was incomplete', {
    truncated: capture.truncated === true,
    quality: capture.quality?.state,
  });
}

export function androidSnapshotPublicationInput(
  capture: AndroidSnapshotCapture,
): AndroidSnapshotPublicationInput {
  const publication: AndroidSnapshotPublicationInput = stampSnapshotIdentity(capture, {
    backend: 'android',
    producer: 'android-uiautomator',
  });
  const evidence = capture[androidCaptureEvidence];
  attachSnapshotClickabilityEvidence(publication, evidence.clickability);
  if (evidence.occlusionContext) {
    attachSnapshotOcclusionContextEvidence(publication, evidence.occlusionContext);
  }
  if (evidence.screenReaderOrder) {
    attachSnapshotScreenReaderOrderEvidence(publication, evidence.screenReaderOrder);
  }
  return publication;
}

/**
 * Physical pixels per density-independent pixel that each Android device last reported, keyed by
 * device id and owned by the daemon runtime, so two runtimes in one process never share an entry.
 * Every helper snapshot replaces its entry, and one that reports no density (an older helper)
 * forgets it, so the next read takes `wm density` again. A fold forgets it, since it can switch the
 * display, and so do a boot and a shutdown, since another emulator can come up on the same serial.
 * `undefined` forgets the entry.
 */
const pixelDensitySlot = Symbol('androidPixelDensity');
const pixelDensityByDevice = (): Map<string, number> =>
  runtimeSlot(pixelDensitySlot, () => new Map<string, number>());

export function rememberAndroidPixelDensity(
  device: Pick<DeviceInfo, 'id'>,
  pixelDensity: number | undefined,
): void {
  if (isUsablePixelDensity(pixelDensity)) pixelDensityByDevice().set(device.id, pixelDensity);
  else pixelDensityByDevice().delete(device.id);
}

export function readRememberedAndroidPixelDensity(
  device: Pick<DeviceInfo, 'id'>,
): number | undefined {
  return pixelDensityByDevice().get(device.id);
}

/**
 * Reads `adb shell wm density`. With an override set it prints `Override density:` beside
 * `Physical density:`, and the override is what apps lay out with, so it wins. Android defines one
 * dp as one pixel at 160 dpi.
 */
export function parseAndroidWmDensity(stdout: string): number | undefined {
  const line = /Override density:\s*(\d+)/.exec(stdout) ?? /Physical density:\s*(\d+)/.exec(stdout);
  const dpi = Number(line?.[1]);
  return isUsablePixelDensity(dpi) ? dpi / 160 : undefined;
}

function isUsablePixelDensity(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}
