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

export type WebTextEntryOptions = {
  /** The pause between two typed characters; absent or 0 sends the whole text at once. */
  delayMs?: number;
  signal?: AbortSignal;
};

export type WebSnapshotOptions = {
  interactiveOnly?: boolean;
  depth?: number;
  scope?: string;
  includeRects?: boolean;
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
  click(x: number, y: number, ref?: string): Promise<void>;
  clickRef?(ref: string): Promise<void>;
  /** Move the pointer to a point without pressing, raising the page's hover state. */
  hover?(x: number, y: number, ref?: string): Promise<void>;
  /** Hover a snapshot ref through the provider's own element handle. */
  hoverRef?(ref: string): Promise<void>;
  fill(x: number, y: number, text: string, options?: WebTextEntryOptions): Promise<void>;
  fillRef?(ref: string, text: string, options?: WebTextEntryOptions): Promise<void>;
  typeText(text: string, options?: WebTextEntryOptions): Promise<void>;
  scroll(
    direction: ScrollDirection,
    options?: { amount?: number; pixels?: number; durationMs?: number },
  ): Promise<Record<string, unknown> | void>;
  readText?(x: number, y: number): Promise<string>;
  dumpNetwork?(options?: BackendDumpNetworkOptions): Promise<BackendDumpNetworkResult>;
  probeAudio?(options: WebAudioProbeOptions): Promise<WebAudioProbeResult>;
};
