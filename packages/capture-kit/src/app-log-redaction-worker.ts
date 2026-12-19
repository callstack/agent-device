import { parentPort } from 'node:worker_threads';
import { redactAppLogText, redactCompleteAppLogText } from './capture-admission/app-log-files.ts';

/**
 * Worker thread entry that runs the app-log writer's redaction off the daemon event loop, so a
 * valid but pathological host pattern cannot stall it. Spawned lazily by `bounded-redaction.ts`
 * and published as the `internal/app-log-redaction-worker` build entry, which is what lets the
 * published CLI resolve it from the built bundle.
 */

type RedactionRequest = Readonly<{
  id: number;
  jobs: readonly Readonly<{ text: string; complete: boolean }>[];
  patterns: readonly RegExp[];
}>;

parentPort?.on('message', (request: RedactionRequest) => {
  try {
    const results = request.jobs.map(({ text, complete }) => {
      let matched = false;
      const onMatch = () => {
        matched = true;
      };
      return {
        text: complete
          ? redactCompleteAppLogText(text, request.patterns, onMatch)
          : redactAppLogText(text, request.patterns, onMatch),
        matched,
      };
    });
    parentPort?.postMessage({ id: request.id, ok: true, results });
  } catch {
    parentPort?.postMessage({ id: request.id, ok: false });
  }
});
