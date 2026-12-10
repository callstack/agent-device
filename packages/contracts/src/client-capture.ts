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
     * or its rect. iOS simulator only; costs one accessibility round trip per merged element.
     */
    customActions?: SnapshotCommandOptionFields['customActions'];
    timeoutMs?: number;
    /**
     * #1271 stage 2 (ADR 0012 amendment): `snapshot` is observation-only and
     * excluded from a repair-armed heal by default; `record` forces it
     * through. Mutually exclusive with `noRecord`.
     */
    noRecord?: boolean;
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
   * The keyboard band this capture's producer measured (#2660), in the same orientation space as the
   * node rects. The acting commands read it off the session state they act with; it is published so a
   * caller can see the band a `tap_keyboard_occludes_target` refusal measured against. Absent means
   * the producer measured no band and the tap guard derived one from the tree.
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
   * The box the node rects are measured in, as the producer measured it (#3182). Same coordinate
   * space and orientation as the rects beside it, so a consumer scales and clips against the screen
   * it is being shown instead of inferring it from the largest rect on screen.
   *
   * Which surface it names is the producer's answer, not always the physical panel: the app window
   * for iOS (so iPad Split View and a foldable panel do not inflate it), the screen the bounds were
   * measured on for Android and Apple TV. Absent means the producer measured no box — a desktop
   * capture whose rects are absolute in window space, a backend that reads a tree without reading a
   * screen, or a raw projection nothing validated a box against — and never a zero. This is the full
   * screen size only; content-safe gesture bounds stay with #1821.
   */
  viewport?: SnapshotViewportSize;
  /**
   * iOS: whether the capture read a modal presentation over the app (#3565), decided on the acquired
   * tree before interactive filtering, compaction, depth, or scope. `'absent'` is a positive reading;
   * a capture whose producer could not decide — or did not speak — reports `'unknown'`, and absence
   * of the field means a non-iOS producer or an older runner published nothing.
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
   * ADR 0014: the response-level ref-frame epoch the plain node refs were minted
   * from. A ref-issuing snapshot carries it ONCE (nodes stay plain `@e12` for the
   * token budget); pair a ref with it (`@e12-s<refsGeneration>`) before a mutation.
   */
  refsGeneration?: number;
  /**
   * Digest response view only: a capped list of `{ ref, label? }` pairs taken
   * from the full `nodes` tree so the MCP layer can still pin refs when the
   * default-level `nodes` payload is intentionally omitted.
   */
  refs?: Array<{ ref: string; label?: string }>;
  /**
   * ADR 0016 (#4564): a remote recording's script version this capture recorded was not delivered.
   * The capture kept its success, so the caller file may hold an older version.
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
   * ADR 0016 (#4564): a remote recording's script version this capture recorded was not delivered.
   * The capture kept its success, so the caller file may hold an older version.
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
