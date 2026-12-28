import type { CliFlags } from '@agent-device/contracts/command';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import {
  flushDiagnosticsToSessionFile,
  getDiagnosticsMeta,
  withDiagnosticsScope,
} from '@agent-device/host-kit/diagnostics';
import { asAppError, normalizeError, type AppError } from '@agent-device/kernel/errors';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import { listRemoteConnectionSessions } from '@agent-device/remote/remote-connection-state';
import { listCloudConnectionSessions } from '../connection/cloud-connection-record.ts';
import { exitAfterFlush, writeStdout } from '../process-exit.ts';
import type { DisconnectOutcome } from './router-types.ts';
import { writeCommandOutput } from './shared.ts';

/**
 * Runs `disconnect --session <name>` for every connection saved in the state directory, all at the
 * same time: each session has its own lock, and the shared records change in synchronous steps.
 * Every run gets the scanned directory as its state directory, whatever its profile names.
 */
export async function disconnectAll(
  host: HostEnvironment,
  flags: CliFlags,
  disconnect: (
    flags: CliFlags,
    onDisconnected: (outcome: DisconnectOutcome) => void,
  ) => Promise<void>,
): Promise<void> {
  const { baseDir } = resolveDaemonPaths(flags.stateDir, host);
  const saved = [listCloudConnectionSessions, listRemoteConnectionSessions].flatMap((list) => {
    try {
      return list(baseDir);
    } catch (error) {
      return [asAppError(error)];
    }
  });
  const release = async (session: string | AppError): Promise<DisconnectOutcome> => {
    if (typeof session !== 'string') return failedOutcome(session);
    try {
      const reported = Promise.withResolvers<DisconnectOutcome>();
      await disconnect(
        { ...flags, stateDir: baseDir, session, remoteConfig: undefined },
        reported.resolve,
      );
      return await reported.promise;
    } catch (error) {
      return failedOutcome(error, session);
    }
  };
  const outcomes = await Promise.all(
    [...new Set(saved)].map(async (session) => {
      const scope = {
        ...getDiagnosticsMeta(),
        session: typeof session === 'string' ? session : undefined,
      };
      const outcome = await withDiagnosticsScope(scope, () => release(session));
      if (!flags.json) {
        const line = outcome.text().replaceAll(/\s*\n\s*/g, ' ');
        writeStdout(`${outcome.data.session ?? '(unknown)'}: ${line}\n`);
      }
      return outcome;
    }),
  );
  const sessions = outcomes.map(({ data }) => data);
  await writeCommandOutput(flags, { sessions }, () =>
    sessions.length === 0 ? 'No remote connections.' : null,
  );
  if (outcomes.some(({ status }) => status === 'unreleased')) await exitAfterFlush(1);
}

function failedOutcome(failure: unknown, session?: string): DisconnectOutcome {
  const error = normalizeError(failure, {
    diagnosticId: getDiagnosticsMeta().diagnosticId,
    logPath: flushDiagnosticsToSessionFile({ force: true })?.path,
  });
  return {
    data: { session, released: false, error },
    text: () => `Could not disconnect. ${error.message} ${error.hint ?? ''}`,
    status: 'unreleased',
  };
}
