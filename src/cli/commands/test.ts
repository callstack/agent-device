import { readInputFromCli, runCommand } from '@agent-device/command-surface';
import { exitAfterFlush } from '../process-exit.ts';
import { renderReplayTestResponse } from '../replay-test/reporting.ts';
import type { ClientCommandHandler } from './router-types.ts';

export const testCommand: ClientCommandHandler = async ({
  client,
  positionals,
  flags,
  debug,
  replayTestReporterRuntime,
}) => {
  const suite = await runCommand(client, 'test', readInputFromCli('test', positionals, flags));
  const exitCode = await renderReplayTestResponse({
    suite,
    debug,
    verbose: flags.verbose,
    json: flags.json,
    reporter: flags.reporter,
    reportJunit: flags.reportJunit,
    reporterRuntime: replayTestReporterRuntime,
  });
  // #1596: the suite summary is what a piped caller reads; exit only after it reaches the pipe.
  if (exitCode !== 0) await exitAfterFlush(exitCode);
  return true;
};
