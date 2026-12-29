import { awaitWithSignal } from '@agent-device/kernel/await-with-signal';
import { AppError } from '@agent-device/kernel/errors';
import type { LimrunRuntimeDependencies } from './runtime-dependencies.ts';
import type { ProviderAppLogReader } from '@agent-device/capture-kit/provider-app-log';
import type { LogStream } from '@limrun/api/ios-client';
import type { LimrunIosHost } from './ios-host.ts';
import { safeInstanceErrorText } from './error-text.ts';

const MAX_LOG_BYTES = 1024 * 1024;

/** Keeps app console and filtered unified logs in one bounded tail for the shared log collector. */
export function createLimrunIosAppLogReader(
  input: Parameters<LimrunRuntimeDependencies['ios']['createAppLogReader']>[0],
  loadPlistParser: () => Promise<LimrunIosHost['apple']['tools']['parsePlist']>,
): ProviderAppLogReader {
  const lifetime = new AbortController();
  let active: { app: string; controller: AbortController; streams: LogStream[] } | undefined;
  const metadataReads = new Set<Promise<void>>();
  let activeApp: string | undefined;
  let failure: Error | undefined;
  const lines = createLogTail();
  const credentials = [`Bearer ${input.token}`];
  const append = (line: string) => lines.push(safeInstanceErrorText(line, credentials));
  const stop = () => {
    const owned = active;
    active = undefined;
    owned?.controller.abort();
    for (const stream of owned?.streams ?? []) stream.stop();
  };
  const start = (app: string) => {
    const owned = { app, controller: new AbortController(), streams: [] as LogStream[] };
    active = owned;
    const signal = AbortSignal.any([lifetime.signal, owned.controller.signal]);
    const consoleStream = input.client.streamAppLog(app);
    owned.streams.push(consoleStream);
    const systemStream = input.client.streamSyslog();
    owned.streams.push(systemStream);
    let executable: string | undefined;
    let metadataReady = false;
    const pendingLines = createLogTail();
    consoleStream.on('line', (line) => {
      if (active === owned) append(line);
    });
    systemStream.on('line', (line) => {
      if (active !== owned) return;
      if (metadataReady) {
        if (matchesAppleLogTarget(line, app, executable)) append(line);
      } else {
        pendingLines.push(line);
      }
    });
    for (const stream of owned.streams) {
      stream.on('error', (error) => {
        if (active === owned) failure = error;
      });
      stream.on('close', () => {
        if (!lifetime.signal.aborted && active === owned)
          failure = new Error('Limrun log stream closed');
      });
    }
    // Metadata can outlive a short poll, but never the app's streams or the reader.
    const pending = (async () => {
      try {
        const { readLimrunAppInfo } = await import('./ios-files.ts');
        const info = await readLimrunAppInfo(input, await loadPlistParser(), app, signal).catch(
          (error: unknown) => {
            if (
              error instanceof AppError &&
              error.details?.reason === 'limrun_download_endpoint_blocked'
            ) {
              return null;
            }
            throw error;
          },
        );
        if (active !== owned) return;
        executable =
          typeof info?.CFBundleExecutable === 'string' ? info.CFBundleExecutable : undefined;
        metadataReady = true;
        for (const line of pendingLines.recent())
          if (matchesAppleLogTarget(line, app, executable)) append(line);
      } catch (error) {
        if (!signal.aborted && active === owned)
          failure = error instanceof Error ? error : new Error(String(error));
      } finally {
        pendingLines.clear();
      }
    })();
    metadataReads.add(pending);
    void pending.finally(() => metadataReads.delete(pending));
  };
  return {
    readLogs: async (app, limit, signal) => {
      const bounded = AbortSignal.any([lifetime.signal, signal]);
      bounded.throwIfAborted();
      if (failure) {
        const error = failure;
        failure = undefined;
        stop();
        throw error;
      }
      if (active?.app !== app) {
        stop();
        if (activeApp !== app) {
          lines.clear();
          activeApp = app;
        }
        try {
          // Read retained console history before subscribing; restarting the collector must not lose it.
          const history = await awaitWithSignal(input.client.appLogTail(app, limit), bounded);
          lines.clear();
          for (const line of history.split('\n')) if (line) append(line);
          start(app);
        } catch (error) {
          stop();
          throw error;
        }
      }
      return lines.recent(limit).join('\n');
    },
    [Symbol.asyncDispose]: async () => {
      lifetime.abort();
      stop();
      await Promise.all(metadataReads);
    },
  };
}

function createLogTail() {
  let lines: string[] = [];
  let head = 0;
  let bytes = 0;
  return {
    push(line: string) {
      lines.push(line);
      bytes += Buffer.byteLength(line) + 1;
      while (bytes > MAX_LOG_BYTES) {
        bytes -= Buffer.byteLength(lines[head]!) + 1;
        lines[head++] = '';
      }
      if (head * 2 >= lines.length) {
        lines = lines.slice(head);
        head = 0;
      }
    },
    recent(limit = Infinity) {
      const count = Math.trunc(limit) || 0;
      return lines.slice(count > 0 ? Math.max(head, lines.length - count) : head - count);
    },
    clear() {
      lines.length = 0;
      head = 0;
      bytes = 0;
    },
  };
}

/** Matches the fields retained by a formatted simulator log stream. */
function matchesAppleLogTarget(
  line: string,
  appBundleId: string,
  executableName?: string,
): boolean {
  const record =
    /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+ \S+ (.+?)\[\d+(?::[^\]]+)?\](?: \(([^)]*)\))?/.exec(
      line,
    );
  if (!record) return false;
  const [, process, subsystem] = record;
  return (
    subsystem === appBundleId ||
    subsystem?.startsWith(`${appBundleId}.`) === true ||
    process === executableName ||
    process?.toLowerCase() === appBundleId.toLowerCase()
  );
}
