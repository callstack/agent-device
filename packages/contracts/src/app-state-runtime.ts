import type { AppleApplicationState } from '@agent-device/kernel/snapshot';
import type { LocalInteractorOperationResolver } from './interactor-operation-binding.ts';

/** A named app requests its live state. An unscoped Android read asks for the foreground app. */
export type AppStateRuntimeInput = Readonly<{ appBundleId?: string }>;

/** Neutral foreground identity returned by a selected platform/provider runtime. */
export type AppStateRuntimeResult = Readonly<{
  package?: string;
  activity?: string;
  /**
   * Apple reports the named app's state from an already live runner. Android reports only
   * `notRunning` when ActivityManager confirms the package has no process.
   */
  applicationState?: AppleApplicationState;
}>;

export type AppStateRuntimeOperations = Readonly<{
  appState(input?: AppStateRuntimeInput): Promise<AppStateRuntimeResult>;
}>;

/** Resolves the selected owner's interactor, as every other local interactor-backed read does. */
export type AppStateInteractorResolver = LocalInteractorOperationResolver;
