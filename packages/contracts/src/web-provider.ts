import type { ReasonTable } from '@agent-device/kernel/errors';
import type { ScrollDirection } from './scroll-gesture.ts';
import type { SessionSurface } from './session-surface.ts';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import type { BackendDumpNetworkOptions, BackendDumpNetworkResult } from './backend-diagnostics.ts';
import type { AudioProbeResult } from './audio-probe-result.ts';

export type WebOpenOptions = {
  url?: string;
};

export type WebScreenshotOptions = {
  fullscreen?: boolean;
  stabilize?: boolean;
  surface?: SessionSurface;
};

export const WEB_SNAPSHOT_REASONS = {
  // A compound selector required a test ID that the browser could not read.
  testIdReadFailed: { reason: 'web-test-id-read-failed' },
} as const satisfies ReasonTable<'web provider'>;

export type WebSnapshotOptions = {
  interactiveOnly?: boolean;
  depth?: number;
  scope?: string;
  includeRects?: boolean;
  requireTestIds?: boolean;
  testIdsOnly?: boolean;
  surface?: SessionSurface;
  signal?: AbortSignal;
};

export type WebSnapshotResult = {
  nodes: RawSnapshotNode[];
  testIds?: readonly string[];
  truncated?: boolean;
};

export type WebAudioProbeAction = 'start' | 'status' | 'stop';

export type WebAudioProbeOptions = {
  action: WebAudioProbeAction;
  durationMs?: number;
  bucketMs?: number;
};

export type WebAudioProbeResult = AudioProbeResult & {
  source: 'media-elements';
  mediaElementCount: number;
};

export type WebProvider = {
  open(target: string, options?: WebOpenOptions): Promise<void>;
  close(target?: string): Promise<void>;
  startRecording?(outPath: string): Promise<void>;
  stopRecording?(): Promise<void>;
  snapshot(options?: WebSnapshotOptions): Promise<WebSnapshotResult>;
  screenshot(outPath: string, options?: WebScreenshotOptions): Promise<void>;
  setViewport(width: number, height: number): Promise<void>;
  click(x: number, y: number): Promise<void>;
  clickRef?(ref: string): Promise<void>;
  /** Move the pointer to a point without pressing, raising the page's hover state. */
  hover?(x: number, y: number): Promise<void>;
  /** Hover a snapshot ref through the provider's own element handle. */
  hoverRef?(ref: string): Promise<void>;
  fill(x: number, y: number, text: string, options?: { delayMs?: number }): Promise<void>;
  fillRef?(ref: string, text: string, options?: { delayMs?: number }): Promise<void>;
  typeText(text: string, options?: { delayMs?: number }): Promise<void>;
  scroll(
    direction: ScrollDirection,
    options?: { amount?: number; pixels?: number; durationMs?: number },
  ): Promise<Record<string, unknown> | void>;
  readText?(x: number, y: number): Promise<string>;
  dumpNetwork?(options?: BackendDumpNetworkOptions): Promise<BackendDumpNetworkResult>;
  probeAudio?(options: WebAudioProbeOptions): Promise<WebAudioProbeResult>;
};
