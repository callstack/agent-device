// The internal request envelope every client call is projected into. The command façade carries it,
// not the client façade, so the package root's client types do not publish it.

import type { AppsFilter } from './app-inventory.ts';
import type { BackMode } from './back-mode.ts';
import type { ClickButton } from './click-button.ts';
import type { RecordingExportQuality } from './recording-export-quality.ts';
import type { RecordingScope } from './recording-scope.ts';
import type { ScreenshotRequestFlags } from './screenshot.ts';
import type { SwipePattern } from './scroll-gesture.ts';
import type { SessionSurface } from './session-surface.ts';
import type {
  DaemonInstallSource,
  NetworkIncludeMode,
  SessionRuntimeHints,
} from '@agent-device/kernel/contracts';
import type { SnapshotCommandOptionFields } from '@agent-device/kernel/snapshot';
import type { BootPickPolicy } from '@agent-device/kernel/device';
import type { DaemonBatchStep } from './batch-step.ts';
import type { ReplayRequestFields } from './replay-request-fields.ts';
import type { CliFlags } from './cli-flags.ts';
import type { AgentDeviceClientConfig, AgentDeviceSelectionOptions } from './client-connection.ts';

export type CommandExecutionOptions = Partial<ScreenshotRequestFlags> &
  ReplayRequestFields &
  SnapshotCommandOptionFields & {
    positionals?: string[];
    kind?: string;
    out?: string;
    artifact?: string;
    dsym?: string;
    searchPath?: string;
    count?: number;
    fps?: number;
    recordingScope?: RecordingScope;
    quality?: RecordingExportQuality;
    hideTouches?: boolean;
    intervalMs?: number;
    delayMs?: number;
    durationMs?: number;
    holdMs?: number;
    jitterPx?: number;
    pixels?: number;
    /** Scroll: repeat passes until this selector is visible on screen. */
    until?: string;
    maxPasses?: number;
    doubleTap?: boolean;
    verify?: boolean;
    settle?: boolean;
    settleQuietMs?: number;
    settleIgnore?: string;
    clickButton?: ClickButton;
    pauseMs?: number;
    pattern?: SwipePattern;
    headless?: boolean;
    pick?: BootPickPolicy;
    restart?: boolean;
    replayBackend?: string;
    findFirst?: boolean;
    findLast?: boolean;
    networkInclude?: NetworkIncludeMode;
    batchOnError?: 'stop';
    batchMaxSteps?: number;
    batchSteps?: DaemonBatchStep[];
  };

export type InternalClientConfig = AgentDeviceClientConfig & Pick<CliFlags, 'daemonRpcTarget'>;

export type InternalRequestOptions = InternalClientConfig &
  AgentDeviceSelectionOptions &
  CommandExecutionOptions & {
    runtime?: SessionRuntimeHints;
    overlayRefs?: boolean;
    surface?: SessionSurface;
    osVersion?: string;
    imageTag?: string;
    deviceMode?: string;
    deviceBaseline?: string;
    deviceNeeds?: string[];
    physical?: boolean;
    activity?: string;
    launchConsole?: string;
    launchArgs?: string[];
    relaunch?: boolean;
    shutdown?: boolean;
    saveScript?: boolean | string;
    /** #1258: overwrite an existing --save-script target instead of refusing. Alias: --overwrite. */
    force?: boolean;
    metroReverse?: boolean;
    testIme?: boolean;
    noRecord?: boolean;
    /** Fill-only script parameter name used to publish `${VAR}` instead of literal text. */
    recordAs?: string;
    /** #1271 stage 2: force-record this action; mutually exclusive with `noRecord`. */
    record?: boolean;
    backMode?: BackMode;
    metroHost?: string;
    metroPort?: number;
    bundleUrl?: string;
    launchUrl?: string;
    appsFilter?: AppsFilter;
    installSource?: DaemonInstallSource;
    retainMaterializedPaths?: boolean;
    materializedPathRetentionMs?: number;
    materializationId?: string;
    leaseTtlMs?: number;
    provider?: string;
    providerSessionId?: string;
    /**
     * Cancels this one call in flight; never crosses the wire. The client hands it to the transport
     * context and rejects its own promise on abort even when a custom transport ignores it.
     */
    signal?: AbortSignal;
  };
