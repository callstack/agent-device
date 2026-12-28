import type { DaemonWireRequest } from '@agent-device/contracts/command';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import type { RequestProgressEvent, RequestProgressSink } from '@agent-device/contracts/progress';
// Type-only: importing `node:http` for a value eagerly initializes undici
// (~9ms in a fresh process), which the default socket transport never needs.
import type http from 'node:http';
import type { Socket } from 'node:net';
import type { DaemonInfo } from './daemon-client-metadata.ts';
import { AppError } from '@agent-device/kernel/errors';
import { consumeTextLines } from '@agent-device/host-kit/transport';
import { DAEMON_TRANSPORT_REASONS } from './daemon-client-transport-reasons.ts';
import {
  isDaemonProgressEnvelope,
  isDaemonResponseEnvelope,
  shouldStreamRequestProgress,
} from '@agent-device/daemon-contracts/request-progress-protocol';

type ProgressLineReader = {
  handleLine(line: string): boolean;
};

type ProgressResponseFormat = 'socket-legacy' | 'ndjson-envelope';

function createInvalidDaemonResponseError(
  req: DaemonWireRequest,
  line: string,
  cause?: unknown,
): AppError {
  return new AppError(
    'COMMAND_FAILED',
    'Invalid daemon response',
    {
      requestId: req.meta?.requestId,
      reason: DAEMON_TRANSPORT_REASONS.replyInvalid.reason,
      line,
    },
    cause instanceof Error ? cause : undefined,
  );
}

function createProgressLineReader(options: {
  req: DaemonWireRequest;
  onProgress?: RequestProgressSink;
  responseFormat: ProgressResponseFormat;
  onResponse(response: DaemonResponse): void;
  onError(error: unknown): void;
}): ProgressLineReader {
  const finishWithError = (error: unknown): true => {
    options.onError(error);
    return true;
  };

  return {
    handleLine(line) {
      let message: unknown;
      try {
        message = JSON.parse(line) as unknown;
      } catch (error) {
        return finishWithError(createInvalidDaemonResponseError(options.req, line, error));
      }

      if (isDaemonProgressEnvelope(message)) {
        try {
          options.onProgress?.(message.event);
          return false;
        } catch (error) {
          return finishWithError(error);
        }
      }

      if (isDaemonResponseEnvelope<DaemonResponse>(message)) {
        options.onResponse(message.response);
        return true;
      }

      if (options.responseFormat === 'socket-legacy') {
        options.onResponse(message as DaemonResponse);
        return true;
      }

      return finishWithError(
        createInvalidDaemonResponseError(
          options.req,
          line,
          new Error('Missing daemon progress response envelope'),
        ),
      );
    },
  };
}

const COLD_OPEN_REQUEST_TIMEOUT_MS = 600_000;

/** Only a local `open` without `--timeout` may outlast its limit, so it always asks for progress. */
export function mayExtendForColdStart(
  info: Pick<DaemonInfo, 'baseUrl'>,
  req: Pick<DaemonWireRequest, 'command' | 'flags'>,
): boolean {
  return !info.baseUrl && req.command === 'open' && req.flags?.timeoutMs === undefined;
}

/** Watches progress for a cold start; from then on `extends()` holds until 10 minutes have passed. */
export function watchColdStart(
  info: DaemonInfo,
  req: DaemonWireRequest,
  onProgress?: RequestProgressSink,
) {
  const deadline = performance.now() + COLD_OPEN_REQUEST_TIMEOUT_MS;
  let cold = false;
  return {
    onProgress: (event: RequestProgressEvent): void => {
      cold ||= event.type === 'command' && event.coldStart === true;
      onProgress?.(event);
    },
    extends: () => cold && mayExtendForColdStart(info, req) && performance.now() < deadline,
  };
}

export function shouldReadDaemonProgressStream(
  req: DaemonWireRequest,
  contentType: string | string[] | undefined,
): boolean {
  return (
    shouldStreamRequestProgress(req) &&
    String(Array.isArray(contentType) ? contentType.join(',') : (contentType ?? '')).includes(
      'application/x-ndjson',
    )
  );
}

export function readDaemonSocketProgressResponse(
  socket: Socket,
  options: {
    req: DaemonWireRequest;
    onProgress?: RequestProgressSink;
    isSettled: () => boolean;
    resolve: (response: DaemonResponse) => void;
    reject: (error: unknown) => void;
    clearTimeout: () => void;
  },
): void {
  const { req, isSettled, resolve, reject, clearTimeout } = options;
  let buffer = '';
  const lineReader = createProgressLineReader({
    req,
    onProgress: options.onProgress,
    responseFormat: 'socket-legacy',
    onResponse(response) {
      clearTimeout();
      resolve(response);
      socket.end();
    },
    onError(error) {
      clearTimeout();
      reject(error);
    },
  });

  socket.setEncoding('utf8');
  socket.on('data', (chunk) => {
    if (isSettled()) return;
    const parsed = consumeTextLines(buffer, chunk);
    buffer = parsed.buffer;
    for (const line of parsed.lines) {
      if (lineReader.handleLine(line)) return;
    }
  });
  socket.on('end', () => {
    if (isSettled()) return;
    const line = buffer.trim();
    if (line && lineReader.handleLine(line)) return;
    clearTimeout();
    reject(createInvalidDaemonResponseError(req, line));
  });
}

export function readDaemonHttpProgressResponse(
  res: http.IncomingMessage,
  options: {
    req: DaemonWireRequest;
    onProgress?: RequestProgressSink;
    handleResponseBody: (body: string) => void;
    reject: (error: unknown) => void;
    clearTimeout: () => void;
  },
): void {
  const { req, handleResponseBody, reject, clearTimeout } = options;
  let buffer = '';
  let settled = false;
  const lineReader = createProgressLineReader({
    req,
    onProgress: options.onProgress,
    responseFormat: 'ndjson-envelope',
    onResponse(response) {
      settled = true;
      clearTimeout();
      handleResponseBody(JSON.stringify(response));
    },
    onError(error) {
      settled = true;
      clearTimeout();
      reject(error);
    },
  });

  res.setEncoding('utf8');
  res.on('data', (chunk) => {
    if (settled) return;
    const parsed = consumeTextLines(buffer, chunk);
    buffer = parsed.buffer;
    for (const line of parsed.lines) {
      if (line && lineReader.handleLine(line)) return;
    }
  });
  res.on('end', () => {
    if (settled) return;
    const line = buffer.trim();
    if (line && lineReader.handleLine(line)) return;
    settled = true;
    clearTimeout();
    reject(createInvalidDaemonResponseError(req, line));
  });
  res.on('error', (error) => {
    if (settled) return;
    settled = true;
    clearTimeout();
    reject(
      new AppError(
        'COMMAND_FAILED',
        'Failed to read daemon response',
        {
          requestId: req.meta?.requestId,
          reason: DAEMON_TRANSPORT_REASONS.replyUnreadable.reason,
        },
        error instanceof Error ? error : undefined,
      ),
    );
  });
}
