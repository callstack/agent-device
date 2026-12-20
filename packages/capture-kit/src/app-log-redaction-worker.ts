import { parentPort } from 'node:worker_threads';
import type { BoundedRedactionRequest, BoundedRedactionResponse } from './bounded-redaction.ts';
import { redactAppLogText, redactCompleteAppLogText } from './capture-admission/app-log-files.ts';

/**
 * Worker thread entry that runs the app-log writer's redaction off the daemon event loop, so a
 * valid but pathological host pattern cannot stall it. Spawned lazily by `bounded-redaction.ts`
 * and published as the `internal/app-log-redaction-worker` build entry, which is what lets the
 * published CLI resolve it from the built bundle. The request and response contract is the
 * host module's own, shared as types so neither side resolves a second shape of the answer.
 */
parentPort?.on('message', (request: BoundedRedactionRequest) => {
  let response: BoundedRedactionResponse;
  try {
    response = {
      id: request.id,
      status: 'complete',
      results: request.jobs.map(({ text, complete }) => {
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
      }),
    };
  } catch {
    response = { id: request.id, status: 'failed' };
  }
  parentPort?.postMessage(response);
});
