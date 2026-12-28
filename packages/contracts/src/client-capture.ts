import type { ScreenshotCaptureBackend, ScreenshotScreenMask } from './screenshot.ts';
// The public API vocabulary for snapshot, screenshot and diff capture.

import type { SessionSurface } from './session-surface.ts';
import type { PublicSnapshotCaptureAnnotations } from './snapshot-capture-annotations.ts';
import type { SnapshotDiagnosticsSummary } from './snapshot-diagnostics.ts';
import type {
  PresentedSurface,
  SnapshotCommandOptionFields,
  SnapshotKeyboardBandFact,
  SnapshotNode,
  SnapshotUnchanged,
  SnapshotViewportSize,
  SnapshotVisibility,
} from '@agent-device/kernel/snapshot';
import type { ResponseCoordinates, ScriptDeliveryFailure } from '@agent-device/kernel/contracts';
import type { ScreenshotResultData } from './snapshot-types.ts';
import type { PostGestureOutcome } from './snapshot-model.ts';
import type {
  AgentDeviceIdentifiers,
  AgentDeviceRequestOverrides,
  AgentDeviceSelectionOptions,
  DeviceCommandBaseOptions,
} from './client-connection.ts';

// The snapshot capture keys and their value types come from the one snapshot
// option declaration (`SnapshotCommandOptionFields`). `customActions` is lifted
// out of that spread only to carry its editor documentation — a `.d.ts` is read
// where no FlagDefinition resolves, and nothing generates these docs. Its type
// still comes from the declaration, and the prose is the option's ONE
// declaration (the `--actions` FlagDefinition's `inputDescription`) verbatim,
// pinned to it by `commands/command-input-option-field.test.ts`.
export type CaptureSnapshotOptions = AgentDeviceRequestOverrides &
  AgentDeviceSelectionOptions &
  Omit<SnapshotCommandOptionFields, 'customActions'> & {
    /**
     * List the custom actions an element merged away, such as a card's reply control.
     * Not invocable: reach the control via its detail screen, a labeled element elsewhere,
     * or its rect. iOS simulators and physical iPhones and iPads only; costs one accessibility
     * round trip per merged element.
     */
    customActions?: SnapshotCommandOptionFields['customActions'];
    timeoutMs?: number;
    /** Exclude this snapshot from recording. Mutually exclusive with `record`. */
    noRecord?: boolean;
    /**
     * Include this snapshot in a repair recording. Snapshots are excluded by default.
     * Mutually exclusive with `noRecord`.
     */
    record?: boolean;
  };

export type CaptureSnapshotResult = {
  nodes: SnapshotNode[];
  /** Present only when the capture owner establishes whether the tree was truncated. */
  truncated?: boolean;
  appName?: string;
  appBundleId?: string;
  /**
   * Set when this snapshot bound a local iOS simulator session to the app already on screen
   * (snapshot-first). A bare `close` leaves that app running.
   */
  attachedAppBundleId?: string;
  visibility?: SnapshotVisibility;
  unchanged?: SnapshotUnchanged;
  snapshotDiagnostics?: SnapshotDiagnosticsSummary;
  /**
   * Only `visible` and `derived` carry a frame in node coordinates. A `visibility-only` reading
   * has no geometry. `absent` reports no keyboard for this observation. `treeBound` ties the
   * reading to the captured tree. Omission and partial trees alone cannot establish absence.
   * A `tap_keyboard_occludes_target` refusal can use a measured or tree-derived frame.
   */
  keyboard?: SnapshotKeyboardBandFact;
  /**
   * Text-presentation fact: the bound device serves `keyboard enter`, so text output may fold the
   * software keyboard's own nodes into one notice that names it. Absent keeps every key line, Return
   * included. CLI `--json` output omits it.
   */
  keyboardEnterServed?: true;
  /**
   * Text-presentation fact: the bound device serves `keyboard dismiss`. An Android text snapshot folds
   * the input method window into one notice only when this and `keyboardEnterServed` are both
   * present, because that notice names both routes. CLI `--json` output omits it.
   */
  keyboardDismissServed?: true;
  /**
   * Scale and clip node rects in the captured orientation. See {@link SnapshotViewportSize}
   * for platform units. Omitted if no viewport was measured. Gesture bounds can be smaller.
   */
  viewport?: SnapshotViewportSize;
  /**
   * iOS modal state before filtering the tree. `absent` means a complete reading found no modal
   * over the app. Treat `unknown` as inconclusive. An omitted field means there was no reading.
   */
  presentedSurface?: PresentedSurface;
  /**
   * Present when the tree may not show the surface at rest: `unsettled` (still changing after a
   * gesture), `no-effect` (a gesture changed nothing), or `loading` (the app launched by `open`
   * still showed no first screen when its wait ran out).
   */
  postGestureOutcome?: PostGestureOutcome;
  /**
   * Screenshot captured automatically when the semantic snapshot was sparse.
   * Remote clients receive a materialized local path through the daemon artifact channel.
   */
  fallbackScreenshotPath?: string;
  identifiers: AgentDeviceIdentifiers;
  /**
   * Generation shared by the snapshot's refs. Pin a ref as `@e12-s<refsGeneration>` before a
   * mutation.
   */
  refsGeneration?: number;
  /**
   * Digest response view only: a capped list of `{ ref, label? }` pairs taken
   * from the full `nodes` tree so the MCP layer can still pin refs when the
   * default-level `nodes` payload is intentionally omitted.
   */
  refs?: Array<{ ref: string; label?: string }>;
  /**
   * The capture succeeded, but delivery of the recorded script failed. The local file may be
   * stale.
   */
  scriptDeliveryFailure?: ScriptDeliveryFailure;
  /** The unit of the rects, viewport, and keyboard frame, present when the call asked for `dp`. */
  coordinates?: ResponseCoordinates;
} & PublicSnapshotCaptureAnnotations;

export type CaptureScreenshotOptions = AgentDeviceRequestOverrides & {
  path?: string;
  overlayRefs?: boolean;
  /** Crop the capture to the frame of the selector resolved on the same screen. */
  cropOn?: string;
  pixelDensity?: number;
  screenMask?: ScreenshotScreenMask;
  fullscreen?: boolean;
  scale?: number;
  stabilize?: boolean;
  normalizeStatusBar?: boolean;
  /** `runner`: capture an Apple target through the XCTest runner instead of `simctl`. */
  captureBackend?: ScreenshotCaptureBackend;
  surface?: SessionSurface;
};

export type CaptureScreenshotResult = ScreenshotResultData & {
  path: string;
  /**
   * The unit of each overlay ref's node `rect`, present when the call asked for `dp`. An overlay's
   * `overlayRect` and `center` stay in screenshot image pixels.
   */
  coordinates?: ResponseCoordinates;
  /**
   * The capture succeeded, but delivery of the recorded script failed. The local file may be
   * stale.
   */
  scriptDeliveryFailure?: ScriptDeliveryFailure;
  identifiers: AgentDeviceIdentifiers;
};

export type CaptureDiffOptions = DeviceCommandBaseOptions &
  Pick<CaptureSnapshotOptions, 'interactiveOnly' | 'depth' | 'scope' | 'raw'> & {
    kind: 'snapshot';
  };

export type CaptureAuditOptions = DeviceCommandBaseOptions;

export type SelectorSnapshotCommandOptions = Pick<
  CaptureSnapshotOptions,
  'depth' | 'scope' | 'raw'
>;

export type FindSnapshotCommandOptions = Pick<CaptureSnapshotOptions, 'depth' | 'raw'>;
