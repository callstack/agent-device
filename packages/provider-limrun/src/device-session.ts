import type { Interactor } from '@agent-device/contracts/interactor-types';
import { resolveAppsFilter, type AppsFilter } from '@agent-device/contracts/device';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type {
  LimrunAdbProvider,
  LimrunAndroidKeyboardDismissResult,
  LimrunAndroidKeyboardState,
  LimrunHostAdapter,
} from './runtime-dependencies.ts';
import type { LimrunInstanceOwnership } from './instance-access.ts';
import { createLimrunAndroidInteractor, type LimrunAndroidSession } from './android.ts';
import {
  createLimrunIosInteractor,
  installLimrunIosRemoteApp,
  isUserInstalledIosApp,
  type LimrunIosRemoteInstallOptions,
  type LimrunIosRemoteInstallResult,
  type LimrunIosSession,
} from './ios.ts';

export type LimrunRecordingQuality = 5 | 6 | 7 | 8 | 9 | 10;

export type LimrunInstalledApp = {
  id: string;
  name?: string;
  installType?: string;
};

export type LimrunForegroundApp = {
  appId?: string;
  activity?: string;
};

export type LimrunIosCommandResult = {
  code: number;
  stdout: string;
  stderr: string;
};

export type LimrunIosCommandExecution = {
  on(
    event: 'line-stdout' | 'line-stderr',
    listener: (line: string) => void,
  ): LimrunIosCommandExecution;
  on(event: 'exit', listener: (code: number) => void): LimrunIosCommandExecution;
  on(event: 'error', listener: (error: Error) => void): LimrunIosCommandExecution;
  off(
    event: 'line-stdout' | 'line-stderr',
    listener: (line: string) => void,
  ): LimrunIosCommandExecution;
  off(event: 'exit', listener: (code: number) => void): LimrunIosCommandExecution;
  off(event: 'error', listener: (error: Error) => void): LimrunIosCommandExecution;
  wait(): Promise<LimrunIosCommandResult>;
  stop(): void;
};

type LimrunDeviceSessionBase = {
  readonly platform: 'android' | 'ios';
  readonly device: DeviceInfo;
  readonly interactor: Interactor;
  listApps(filter?: AppsFilter): Promise<LimrunInstalledApp[]>;
  pressKey(key: string, modifiers?: string[]): Promise<void>;
  startRecording(options: { recordingId: string; quality?: LimrunRecordingQuality }): Promise<void>;
  /** Stops the identified recorder and answers where the finished file is served; nothing is downloaded. */
  stopRecording(recordingId: string): Promise<{ downloadUrl: string }>;
  /** Fetches a served recording to `outPath` within a fixed deadline. Retriable while the instance lives. */
  downloadRecording(input: { downloadUrl: string; outPath: string }): Promise<void>;
};

type LimrunRecordingClient = {
  startRecordingSession(options: {
    recordingId: string;
    quality?: LimrunRecordingQuality;
    persist?: { ttlSeconds: number };
  }): Promise<string>;
  stopRecordingSession(recordingId: string): Promise<string>;
};

/**
 * The SDK's own inline download has no deadline, and the deadline given here may not outlive the
 * `record stop` request that carries it: past that window the CLI resets a local daemon
 * mid-transfer, which loses the memoized stop answer with the file. `record` runs on the default
 * request envelope, so this cuts itself off inside it and the next `record stop` retries the
 * served URL typed instead.
 */
const LIMRUN_RECORDING_DOWNLOAD_TIMEOUT_MS = 60_000;

export type LimrunAndroidDeviceSession = LimrunDeviceSessionBase & {
  readonly platform: 'android';
  readonly adb: LimrunAdbProvider;
  getForegroundApp(signal?: AbortSignal): Promise<LimrunForegroundApp | undefined>;
  getKeyboardState(): Promise<LimrunAndroidKeyboardState>;
  dismissKeyboard(): Promise<LimrunAndroidKeyboardDismissResult>;
  readLogs(lineLimit: number): Promise<string>;
  installRemoteApp(url: string): Promise<void>;
};

export type LimrunIosDeviceSession = LimrunDeviceSessionBase & {
  readonly platform: 'ios';
  readonly viewport: { width: number; height: number };
  readLogs(appId: string, lineLimit: number): Promise<string>;
  installRemoteApp(
    url: string,
    options?: LimrunIosRemoteInstallOptions,
  ): Promise<LimrunIosRemoteInstallResult>;
  runSimctl(args: string[]): LimrunIosCommandExecution;
};

export type LimrunDeviceSession = LimrunAndroidDeviceSession | LimrunIosDeviceSession;

export function createLimrunDeviceSession(
  session: LimrunAndroidSession | LimrunIosSession,
): LimrunDeviceSession {
  return session.platform === 'android'
    ? createAndroidDeviceSession(session)
    : createIosDeviceSession(session);
}

function createAndroidDeviceSession(session: LimrunAndroidSession): LimrunAndroidDeviceSession {
  const adb = session.adbProvider.exec;
  return {
    platform: 'android',
    device: session.device,
    interactor: createLimrunAndroidInteractor(session),
    adb: session.adbProvider,
    listApps: async (filter) =>
      await session.dependencies.android.listApps(adb, resolveAppsFilter(filter)),
    getForegroundApp: async (signal) =>
      await session.dependencies.android.getForegroundApp(session.device, adb, signal),
    pressKey: async (key, modifiers) => {
      await session.client.pressKey(key, modifiers);
    },
    getKeyboardState: async () => await session.dependencies.android.getKeyboardState(adb),
    dismissKeyboard: async () => await session.dependencies.android.dismissKeyboard(adb),
    readLogs: async (lineLimit) => await session.dependencies.android.readLogs(adb, lineLimit),
    ...createRecordingOperations(session),
    installRemoteApp: async (url) => {
      await session.client.sendAsset(url);
    },
  };
}

function createIosDeviceSession(session: LimrunIosSession): LimrunIosDeviceSession {
  return {
    platform: 'ios',
    device: session.device,
    interactor: createLimrunIosInteractor(session),
    viewport: {
      width: session.client.deviceInfo.screenWidth,
      height: session.client.deviceInfo.screenHeight,
    },
    listApps: async (filter) =>
      (await session.client.listApps())
        .filter((app) => resolveAppsFilter(filter) === 'all' || isUserInstalledIosApp(app))
        .map((app) => ({
          id: app.bundleId,
          name: app.name,
          installType: app.installType,
        }))
        .sort((left, right) => left.id.localeCompare(right.id)),
    pressKey: async (key, modifiers) => {
      await session.client.pressKey(key, modifiers);
    },
    readLogs: async (appId, lineLimit) => await session.client.appLogTail(appId, lineLimit),
    ...createRecordingOperations(session),
    installRemoteApp: async (url, options) =>
      await installLimrunIosRemoteApp(session, url, options),
    runSimctl: (args): LimrunIosCommandExecution => session.client.simctl(args),
  };
}

/** How long Limrun keeps a recording of an attached instance: 48 hours. */
const ATTACHED_RECORDING_PERSIST = Object.freeze({ ttlSeconds: 48 * 60 * 60 });

function createRecordingOperations(session: {
  readonly client: LimrunRecordingClient;
  readonly apiUrl: string;
  readonly token: string;
  readonly ownership: LimrunInstanceOwnership;
  readonly dependencies: { readonly host: Pick<LimrunHostAdapter, 'downloadFile'> };
}) {
  const { client, token } = session;
  const host = session.dependencies.host;
  // The instance owner is someone else, so the finished MP4 outlives this session for them to list.
  const persist = session.ownership === 'attached' ? ATTACHED_RECORDING_PERSIST : undefined;
  return {
    startRecording: async (options: { recordingId: string; quality?: LimrunRecordingQuality }) => {
      await client.startRecordingSession(persist ? { ...options, persist } : options);
    },
    // Keep downloads separate from stopping so a dropped transfer can be retried.
    stopRecording: async (recordingId: string) => ({
      downloadUrl: await client.stopRecordingSession(recordingId),
    }),
    downloadRecording: async (input: { downloadUrl: string; outPath: string }) => {
      await host.downloadFile({
        url: input.downloadUrl,
        expectedOrigin: new URL(session.apiUrl).origin,
        headers: { Authorization: `Bearer ${token}` },
        destinationPath: input.outPath,
        timeoutMs: LIMRUN_RECORDING_DOWNLOAD_TIMEOUT_MS,
      });
    },
  };
}
