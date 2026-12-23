export const LOG_ACTION_VALUES = [
  'path',
  'start',
  'stop',
  'doctor',
  'mark',
  'clear',
  'read',
] as const;
export type LogAction = (typeof LOG_ACTION_VALUES)[number];

/**
 * Which platform-family log backend serves a device. Declared here rather than in the
 * daemon because `core/platform-plugin/plugin.ts` types its `appLog` facet with it: the
 * plugin names the backend, the daemon owns the backend objects.
 */
export type LogBackend = 'ios-simulator' | 'ios-device' | 'android' | 'harmonyos' | 'macos';

export type AppLogState = 'active' | 'recovering' | 'ended' | 'failed' | 'inactive';

export type AppLogEntryLevel = 'debug' | 'info' | 'warning' | 'error' | 'fatal';

/**
 * One `app.log` line as `logs read` returns it. `log` is a line in a format the daemon parses,
 * `mark` a `logs mark` line, and `raw` anything else: stream preamble, the later lines of a
 * multi-line message, or output from a backend with no parsed format.
 */
export type AppLogEntry = Readonly<{
  kind: 'log' | 'mark' | 'raw';
  /** The line as written, after app-log redaction. */
  raw: string;
  /** The line exceeded the per-line cap; `raw` and any parsed `message` hold its start. */
  clipped?: true;
  /** The timestamp as the line carries it. Device log timestamps name no time zone. */
  timestamp?: string;
  level?: AppLogEntryLevel;
  /** The platform's own level code, such as `Df` or `W`. */
  nativeLevel?: string;
  process?: string;
  pid?: number;
  /** Subsystem and category on Apple platforms, the tag on Android. */
  source?: string;
  message?: string;
}>;
