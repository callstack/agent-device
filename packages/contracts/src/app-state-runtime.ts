import type { AppleApplicationState } from '@agent-device/kernel/snapshot';
import type { LocalInteractorOperationResolver } from './interactor-operation-binding.ts';

/**
 * A named app requests its live state. Android answers it only for one launch, which
 * `launchedAtMs` of the open outcome identifies. An unscoped Android read asks for the foreground app.
 */
export type AppStateRuntimeInput = Readonly<{
  appBundleId?: string;
  launchedAtMs?: number;
  /** Asks a local iOS simulator also for the `exitReason` of this process. */
  launchedPid?: number;
  /** Epoch ms. The `exitReason` is skipped when too little of the request is left. */
  requestDeadlineAtMs?: number;
}>;

/** Neutral foreground identity returned by a selected platform/provider runtime. */
export type AppStateRuntimeResult = Readonly<{
  package?: string;
  activity?: string;
  /**
   * Apple reports the named app's state from an already live runner. Android reports only
   * `notRunning`, when the system recorded that the process of the named launch ended by itself, or
   * that it crashed and waits for the system's crash dialog.
   */
  applicationState?: AppleApplicationState;
  /** With `notRunning`: the fatal error that the system logged, as one redacted line. */
  exitReason?: string;
}>;

export type AppStateRuntimeOperations = Readonly<{
  appState(input?: AppStateRuntimeInput): Promise<AppStateRuntimeResult>;
}>;

/** Resolves the selected owner's interactor, as every other local interactor-backed read does. */
export type AppStateInteractorResolver = LocalInteractorOperationResolver;
