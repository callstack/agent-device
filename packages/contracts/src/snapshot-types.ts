import type { SimulatorCaptureSource } from './screenshot.ts';
import type {
  SnapshotNode,
  SnapshotOptions,
  SnapshotQualityVerdict,
  SnapshotQualityNote,
  IosSnapshotObservation,
  ScreenshotOverlayRef,
  SnapshotCaptureScale,
  SnapshotViewportSize,
} from '@agent-device/kernel/snapshot';
import type { SnapshotState } from '@agent-device/contracts/snapshot-model';
import type { DeviceRotation } from './device-rotation.ts';
import type { SnapshotDiagnosticsSummary } from './snapshot-diagnostics.ts';

export type ScreenshotResultData = {
  path?: string;
  width?: number;
  height?: number;
  logicalWidth?: number;
  logicalHeight?: number;
  pixelDensity?: number;
  /** Display rotation the capture was rendered in; absent when the target reports none. */
  displayRotation?: DeviceRotation;
  simulatorCaptureSource?: SimulatorCaptureSource;
  overlayRefs?: ScreenshotOverlayRef[];
  warnings?: string[];
};
/** What a platform interactor's snapshot capture returns, before the daemon builds `SnapshotState`. */
export type InteractorSnapshotCapture = {
  nodes?: SnapshotNode[];
  truncated?: boolean;
  backend?: string;
  snapshot?: SnapshotState;
  appName?: string;
  appBundleId?: string;
  snapshotDiagnostics?: SnapshotDiagnosticsSummary;
  /**
   * The box the node rects are measured in, as the producer measured it (#3182). Absent means the
   * producer measured no box; see {@link SnapshotViewportSize} for what each producer measures.
   */
  viewport?: SnapshotViewportSize;
  /** See {@link SnapshotCaptureScale}. Absent means the producer published no scale. */
  captureScale?: SnapshotCaptureScale;
  analysis?: { rawNodeCount: number; maxDepth: number };
  androidSnapshot?: AndroidSnapshotBackendMetadata;
  freshness?: {
    action: string;
    retryCount: number;
    staleAfterRetries: boolean;
    reason?: 'empty-interactive' | 'sharp-drop' | 'stuck-route';
  };
  quality?: SnapshotQualityVerdict;
  qualityNotes?: SnapshotQualityNote[];
  warnings?: string[];
  observation?: IosSnapshotObservation;
};
export type BackendSnapshotOptions = SnapshotOptions & {
  includeRects?: boolean;
  requireTestIds?: boolean;
  includeHiddenContentHints?: boolean;
  outPath?: string;
};
export type AndroidSnapshotBackendMetadata = {
  backend: 'android-helper' | 'apksim';
  /**
   * Physical pixels per density-independent pixel of the display the bounds are measured on, as
   * the helper's `DisplayMetrics` report it (2.625 on a 420 dpi phone). Node rects and points are
   * physical pixels, unless the request asked for `coordinateUnit: 'dp'`: then they are already dp,
   * converted with this factor, and `coordinates` names the unit. Absent on an older helper.
   */
  pixelDensity?: number;
  helperVersion?: string;
  helperApiVersion?: string;
  helperTransport?: string;
  helperSessionReused?: boolean;
  installReason?: string;
  waitForIdleTimeoutMs?: number;
  waitForIdleQuietMs?: number;
  timeoutMs?: number;
  maxDepth?: number;
  maxNodes?: number;
  rootPresent?: boolean;
  /** This capture cleared the platform accessibility node cache through UiAutomation.clearCache(). */
  cacheInvalidated?: boolean;
  captureMode?: string;
  systemSurfaceOnly?: boolean;
  /**
   * Package of the foreground application window the snapshot helper captured: active or focused,
   * at the highest layer, and not owned by the system. Absent when the helper saw none.
   */
  foregroundWindowPackage?: string;
  windowCount?: number;
  /**
   * `AccessibilityWindowInfo` types of the listed windows the helper could not serialize because
   * reading their root returned null or threw (`2` is an input method window); `windowCount` counts
   * only the roots it serialized. Empty when every listed window was read. Absent on an older helper.
   */
  missingRootWindowTypes?: number[];
  nodeCount?: number;
  helperTruncated?: boolean;
  elapsedMs?: number;
  presentationFailure?: {
    phase: 'deadline' | 'complexity' | 'regular-invariant';
    workUnits: number;
    maxWorkUnits?: number;
  };
  /** API 23 exposes no sibling drawing order, so same-window occlusion fails conservative. */
  occlusionScanUnavailable?: boolean;
};
export type FindLocator = 'any' | 'text' | 'label' | 'value' | 'role' | 'id';
