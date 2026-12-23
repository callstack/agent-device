import type { VegaTvRemoteKey } from './tv-remote.ts';

/** One Vega CLI answer: what the tool printed and how it exited. */
export type VegaCommandResult = Readonly<{
  stdout: string;
  stderr: string;
  exitCode: number;
}>;

/**
 * How one Vega CLI call runs. The environment and the working directory are not among them: the host
 * the plugin was set up with owns both, so a Vega call never inherits a directory no host named.
 */
export type VegaCommandOptions = Readonly<{
  allowFailure?: boolean;
  timeoutMs?: number;
  detached?: true;
  signal?: AbortSignal;
}>;

/**
 * The Vega host-tool surface the Vega family scopes into a request: the Vega CLI and device shell behind
 * inventory, doctor, app lifecycle, TV remote input, the Automation Toolkit and text entry. Root composition passes a resolved provider
 * back to the Vega plugin without naming its implementation.
 */
/** A device and the app in front on it. */
export type VegaInputSurface = Readonly<{ deviceId: string; appName: string }>;

export type VegaToolProvider = Readonly<{
  isAvailable(signal?: AbortSignal): Promise<boolean>;
  version(options?: VegaCommandOptions): Promise<VegaCommandResult>;
  listDevices(options?: VegaCommandOptions): Promise<VegaCommandResult>;
  checkConnected(deviceId: string, options?: VegaCommandOptions): Promise<VegaCommandResult>;
  launchApp(
    deviceId: string,
    appName: string,
    options?: VegaCommandOptions,
  ): Promise<VegaCommandResult>;
  terminateApp(
    deviceId: string,
    appName: string,
    options?: VegaCommandOptions,
  ): Promise<VegaCommandResult>;
  pressRemote(
    deviceId: string,
    key: VegaTvRemoteKey,
    durationMs?: number,
    options?: VegaCommandOptions,
  ): Promise<VegaCommandResult>;
  /**
   * Deletes backwards from the caret, `repeat` times, in one device command. `KEY_DELETE` is a keyboard key, not
   * a remote button, and this inputd build rejects the repeat count its own help lists, so the repeat is a loop.
   */
  pressDelete(
    deviceId: string,
    repeat: number,
    options?: VegaCommandOptions,
  ): Promise<VegaCommandResult>;
  /**
   * Posts one JSON-RPC request to the device's Automation Toolkit and answers the reply body as it came, empty or
   * not; rejects on an HTTP error status or when no response came.
   */
  callToolkit(deviceId: string, request: string, options?: VegaCommandOptions): Promise<string>;
  /** Types into the focused field; `send_text` types lower case unless Shift is held. */
  sendText(
    deviceId: string,
    text: string,
    input: Readonly<{ holdShift: boolean; intervalMs?: number }>,
    options?: VegaCommandOptions,
  ): Promise<VegaCommandResult>;
  /**
   * Whether a focused field already took a fill itself, with no keyboard dialog, on `surface`. The app is part of
   * the surface, since an app's manifest decides whether a keyboard opens.
   */
  takesKeysInPlace(surface: VegaInputSurface): boolean;
  noteTakesKeysInPlace(surface: VegaInputSurface): void;
  touch(
    deviceId: string,
    point: Readonly<{ x: number; y: number }>,
    options?: VegaCommandOptions,
  ): Promise<VegaCommandResult>;
}>;
