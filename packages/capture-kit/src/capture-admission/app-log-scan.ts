import type { NetworkDumpParserOptions } from '@agent-device/contracts/network-traffic';
import {
  readRecentNetworkTrafficFromText,
  readRedactedNetworkTraffic,
  type NetworkScan,
} from '../network-traffic.ts';
import { appLogRedactionIncompleteError } from './app-log-files.ts';
import { redactAppLogTextsBounded } from './bounded-redaction.ts';

/**
 * One app-log window as a redacted scan: the writer's own redaction over the window, then the
 * scan's render boundary, whose shown values meet the same rules. A window the rules cannot
 * finish redacting is refused with an error, never shown as a dump the rules did not protect.
 */
export async function readRedactedAppLogScan(
  content: string,
  options: NetworkDumpParserOptions,
  patterns: readonly RegExp[],
): Promise<NetworkScan> {
  if (patterns.length === 0) return readRecentNetworkTrafficFromText(content, options);
  const window = await redactAppLogTextsBounded([{ text: content, complete: true }], patterns);
  if (window === undefined) throw appLogRedactionIncompleteError();
  return readRedactedNetworkTraffic(window[0] ?? '', options, async (texts) => {
    const checked = await redactAppLogTextsBounded(
      texts.map((text) => ({ text, complete: false })),
      patterns,
    );
    if (checked === undefined) throw appLogRedactionIncompleteError();
    return checked;
  });
}
