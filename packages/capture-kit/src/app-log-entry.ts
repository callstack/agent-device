import type { AppLogEntry, AppLogEntryLevel } from '@agent-device/contracts/observability';

// `logs mark` writes `[agent-device][mark][<ISO time>] <message>`.
// The patterns let `.` match any character: a line ends at its newline only, so it can still hold a
// carriage return or a Unicode line separator.
const MARK_LINE = /^\[agent-device\]\[mark\]\[([^\]]+)\] (.*)$/s;
// `log stream --style compact`: `<date> <time> <type> <process>[<pid>:<tid>] [<subsystem>:<category>] <message>`.
// The sender image, when the line names one, sits in parentheses before the subsystem (a single-
// token parenthesized message prefix such as `(retry)` is indistinguishable from a sender image
// like `(Foundation)` in compact output and is stripped alongside it; `raw` always keeps the full
// line). A message can open with its own bracket or multi-word parenthesis, so the subsystem needs
// its colon and neither token holds a space. Each part starts on a character the part before it
// cannot end on, which keeps a line of several kilobytes from backtracking.
const APPLE_COMPACT_LINE =
  /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+)\s+([A-Za-z]{1,2})\s+(\S[^[]*?)\[(\d+):[0-9a-f]+\](?:\s+|$)(?:\([^\s)]+\)(?:\s+|$))?(?:\[([^\s\]:]+:[^\s\]]*)\](?:\s+|$))?(.*)$/s;
// `logcat -v time`: `<month>-<day> <time> <priority>/<tag>(<pid>): <message>`. The tag is padded
// with spaces, which are trimmed after the match for the same reason.
const ANDROID_TIME_LINE =
  /^(\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+)\s+([VDIWEFA])\/(.*?)\(\s*(\d+)\): ?(.*)$/s;
// `logcat -v threadtime`, which apksim writes: `<month>-<day> <time> <pid> <tid> <priority> <tag>: <message>`.
// HarmonyOS `hilog` lines differ only in a `<domain>/` before the tag. They have no parsed format.
const ANDROID_THREADTIME_LINE =
  /^(\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+)\s+(\d+)\s+\d+\s+([VDIWEFA]) (?![A-Z][0-9A-Fa-f]{5}\/)(.*?):(?: (.*))?$/s;

const APPLE_LEVELS: Readonly<Record<string, AppLogEntryLevel>> = {
  Db: 'debug',
  I: 'info',
  Df: 'info',
  A: 'info',
  E: 'error',
  F: 'fatal',
};
const ANDROID_LEVELS: Readonly<Record<string, AppLogEntryLevel>> = {
  V: 'debug',
  D: 'debug',
  I: 'info',
  W: 'warning',
  E: 'error',
  F: 'fatal',
  A: 'fatal',
};

/**
 * Read one `app.log` line into an entry. The formats are the ones the app-log backends ask their
 * tools for, so a client does not have to track those flags. A line in no known format is `raw`.
 */
export function parseAppLogLine(line: Readonly<{ text: string; clipped?: true }>): AppLogEntry {
  const base = { raw: line.text, ...(line.clipped ? { clipped: true as const } : {}) };
  const mark = MARK_LINE.exec(line.text);
  if (mark) return { kind: 'mark', ...base, timestamp: mark[1], message: mark[2] };
  const apple = APPLE_COMPACT_LINE.exec(line.text);
  if (apple) {
    const [, timestamp, nativeLevel = '', process, pid, source, message] = apple;
    const level = APPLE_LEVELS[nativeLevel];
    return {
      kind: 'log',
      ...base,
      timestamp,
      ...(level ? { level } : {}),
      nativeLevel,
      process,
      pid: Number(pid),
      ...(source ? { source } : {}),
      message,
    };
  }
  const android = readAndroidLine(line.text);
  if (android) {
    const { timestamp, nativeLevel, tag, pid, message } = android;
    const level = ANDROID_LEVELS[nativeLevel];
    const source = tag.trimEnd();
    return {
      kind: 'log',
      ...base,
      timestamp,
      ...(level ? { level } : {}),
      nativeLevel,
      pid: Number(pid),
      ...(source ? { source } : {}),
      message,
    };
  }
  return { kind: 'raw', ...base };
}

function readAndroidLine(text: string) {
  const time = ANDROID_TIME_LINE.exec(text);
  if (time) {
    const [, timestamp, nativeLevel = '', tag = '', pid, message] = time;
    return { timestamp, nativeLevel, tag, pid, message };
  }
  const threadtime = ANDROID_THREADTIME_LINE.exec(text);
  if (!threadtime) return undefined;
  const [, timestamp, pid, nativeLevel = '', tag = '', message = ''] = threadtime;
  return { timestamp, nativeLevel, tag, pid, message };
}
