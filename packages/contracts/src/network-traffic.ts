import type { NetworkIncludeMode } from '@agent-device/kernel/contracts';
import type { LogBackend } from './logs.ts';
import type { NetworkEntry } from './network-log.ts';

export type NetworkDumpParserOptions = Readonly<{
  path: string;
  exists: boolean;
  backend?: LogBackend;
  maxEntries?: number;
  include?: NetworkIncludeMode;
  maxPayloadChars?: number;
  maxScanLines?: number;
  /** Absolute source-line offset for host-selected text windows. */
  lineNumberOffset?: number;
  /**
   * Gives an Apple connection-opening entry the status and duration of the task summary that
   * follows it. History recovery sets it; a live log window keeps the opening line alone.
   */
  joinCfNetworkOutcomes?: boolean;
  /**
   * The configured `AGENT_DEVICE_APP_LOG_REDACT_PATTERNS` rules, applied to the string values
   * embedded-JSON decoding produced, before truncation, so a secret whose escaped spelling in the
   * log did not match them cannot reach the dump through a decoded field. Absent means no rules
   * are configured; the raw line keeps the redaction its writer already applied.
   */
  redactPatterns?: readonly RegExp[];
}>;

export type NetworkDump = Readonly<{
  path: string;
  exists: boolean;
  scannedLines: number;
  matchedLines: number;
  entries: readonly NetworkEntry[];
  /**
   * How many requests the reader observed but could not name at all, so they
   * are absent from `entries`: an empty dump with a non-zero count is a failed
   * capture, not evidence that nothing was requested. A count rather than the
   * identities behind it, so the response stays bounded however many lines the
   * scan window held.
   */
  unnamedRequests?: number;
  include: NonNullable<NetworkDumpParserOptions['include']>;
  limits: Readonly<{ maxEntries: number; maxPayloadChars: number; maxScanLines: number }>;
}>;
