import type { CoordinateTapTextInputEvidence } from '@agent-device/contracts/interactor-types';
import type { SurfaceScopedNodes } from '@agent-device/contracts/interaction';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import type { DaemonPlatformServices } from '../../platform-services.ts';
import type { CommandFlags } from '@agent-device/contracts/command';
import type { CreateDaemonCommandSurface } from '@agent-device/contracts/daemon-command-surface';
import type { AndroidObservationAdapter } from '@agent-device/contracts/android-observation';
import type { Point, Rect, SnapshotPreferredBackend } from '@agent-device/kernel/snapshot';
import type { SnapshotState } from '@agent-device/contracts/snapshot-model';
import type { RequestCaptureProof } from '../../capture-disclosure.ts';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { CommandSessionStore } from '@agent-device/contracts/runtime-contract';
import type { DeferredInteractionOutcomeMark } from '../../deferred-interaction-outcome.ts';
import type { RecordActionEntry } from '../../session-action-recorder.ts';
import type { BoundContextFromFlags } from '../../context.ts';
import type { DaemonInvokeFn, DaemonRequest } from '../../daemon-request.ts';
import type { SessionRef, SessionState } from '../../session-state.ts';
import type { BoundGestureExecutor } from '../../gesture-runtime.ts';
import type { BoundTouchExecutor } from '../../touch-runtime.ts';
import type { BoundSnapshotCapture } from '../../snapshot-runtime-binding.ts';
import type { recordTouchVisualizationEvent } from '../../recording-gestures.ts';
import type { AuthorizedMutation, SessionStore } from '../../session-store.ts';
import type {
  BindDeviceRuntime,
  InspectDeviceRuntimeFacts,
} from '../../request-runtime-binding.ts';

export type { BoundContextFromFlags } from '../../context.ts';

export type InteractionRouteInput = {
  /** Builds the command surface this request's interaction runtime executes through. */
  createCommandSurface: CreateDaemonCommandSurface;
  req: DaemonRequest;
  sessionName: string;
  logPath?: string;
  sessionStore: SessionStore;
  sessionRef?: SessionRef;
  captureSnapshotForSession?: CaptureSnapshotForSession;
  contextFromFlags: BoundContextFromFlags;
  inspectFacts?: InspectDeviceRuntimeFacts;
  platformServices: DaemonPlatformServices;
  bindDevice?: BindDeviceRuntime;
  androidObservation?: AndroidObservationAdapter;
  /**
   * The foreground repair this request's own capture reported, when it captured at all. A coordinate
   * press consumes no capture and must not be disclosed against an earlier request's tree (#2682).
   */
  captureProof?: RequestCaptureProof;
};

/**
 * The observation capture a request admitted for itself. Only the two constructors that build an
 * observation runtime carry it — never the route input every interaction command shares — so a
 * capture reaches an observation only from the module that admitted it on the owner's facts (#3510).
 */
export type SettleObservationCaptureInput = {
  /**
   * For a route whose action runtime use carries no capture: a coordinate-targeted touch
   * (`tapPoint`/`fillPoint` declare none) or a generic-route action. Without it the post-action
   * observation reads the screen through a different producer than the caller's next command does.
   */
  settleObservationCapture?: BoundSnapshotCapture;
};

/**
 * The session authority the dispatcher hands the `find` route, for the one lifetime it admitted.
 */
export type FindSessionAuthority = Readonly<{
  /** Lifetime-bound session effects: target-context read, ADR 0014 ref-frame expiry, recording. */
  mutations: AuthorizedMutation;
  /**
   * Retained adapter (#5064 remaining debt): find's own target capture writes its observation
   * through the store's snapshot choke point, which is a store-private write no command may hold as
   * an operation yet. So that one leg gets the dispatcher's admitted ref instead of resolving the
   * address again, and no action branch reads it.
   */
  captureRef: SessionRef;
}>;

export type FindRouteInput = {
  createCommandSurface: CreateDaemonCommandSurface;
  req: DaemonRequest;
  sessionName: string;
  logPath: string;
  /**
   * Retained adapter (#5064 remaining debt): the read-only selector-runtime path (`exists`/`wait`/
   * `list`/`get text`/`get attrs`) still resolves its session by address. The mutating actions use
   * `findSession` and reach no store at all.
   */
  sessionStore: SessionStore;
  /** The admitted session's authority; absent when the address has no session. */
  findSession?: FindSessionAuthority;
  invoke: DaemonInvokeFn;
  inspectFacts?: InspectDeviceRuntimeFacts;
  platformServices: DaemonPlatformServices;
  bindDevice?: BindDeviceRuntime;
};

export type CaptureSnapshotForSession = (
  ref: SessionRef,
  flags: CommandFlags | undefined,
  sessionStore: SessionStore,
  contextFromFlags: BoundContextFromFlags,
  options: InteractionSnapshotOptions,
) => Promise<SnapshotState>;

export type RefSnapshotFlagGuardResponse = (
  command: 'press' | 'fill' | 'get' | 'longpress' | 'hover',
  flags: CommandFlags | undefined,
) => DaemonResponse | null;

export type InteractionSessionView = Readonly<{
  device: DeviceInfo;
  appBundleId?: string;
  surface?: SessionState['surface'];
  trace?: SessionState['trace'];
}>;

export type InteractionSnapshotOptions = {
  interactiveOnly: boolean;
  preferredBackend?: SnapshotPreferredBackend;
  androidFreshnessMode?: 'ref-refresh';
  includeRects?: boolean;
  signal?: AbortSignal;
  boundCapture?: BoundSnapshotCapture;
};

export type InteractionCaptureOperation = (
  flags: CommandFlags | undefined,
  options: InteractionSnapshotOptions,
) => Promise<SnapshotState>;

export type InteractionRuntimeInput = {
  createCommandSurface: CreateDaemonCommandSurface;
  requestId?: string;
  flags: CommandFlags | undefined;
  session: InteractionSessionView;
  contextFromFlags: BoundContextFromFlags;
  captureSnapshot: InteractionCaptureOperation;
  runtimeSessions: CommandSessionStore;
  currentAndroidTraversalTime?: import('@agent-device/contracts/backend').AgentDeviceBackend['currentAndroidTraversalTime'];
  expireRefFrame: () => void;
  coordinateTapTextInputEvidence?: (
    point: Point,
    pointObservation: SurfaceScopedNodes | undefined,
  ) => CoordinateTapTextInputEvidence | undefined;
  confirmOffscreenTargetVisible?: (
    node: Pick<import('@agent-device/kernel/snapshot').SnapshotNode, 'identifier' | 'label'>,
    rootViewport: Rect | null,
  ) => Promise<Rect | null>;
  probeTouchReceiver?: (
    target: import('@agent-device/contracts/backend').TouchReceiverTarget,
    signal: AbortSignal | undefined,
  ) => Promise<import('@agent-device/contracts/backend').TouchReceiverVerdict>;
  pairedGestureViewport?: Rect;
  touchExecutor?: BoundTouchExecutor;
  gestures?: BoundGestureExecutor;
  /**
   * The capture every observation on this request reads the screen through: the action binding's
   * own capture when its runtime use carries one, otherwise the capture the request admitted for
   * its observations. Resolved once at construction so no route can mix producers (#3510).
   */
  boundCapture?: BoundSnapshotCapture;
};

export type InteractionGestureVisualization = (
  ...args: Parameters<typeof recordTouchVisualizationEvent> extends [SessionState, ...infer Rest]
    ? Rest
    : never
) => void;

export type InteractionFinalizationOperations = Readonly<{
  recordAction: (entry: RecordActionEntry) => void;
  markDeferredOutcome: (params: DeferredInteractionOutcomeMark) => void;
  isSessionRecording: () => boolean;
  recordGestureVisualization: InteractionGestureVisualization;
}>;
