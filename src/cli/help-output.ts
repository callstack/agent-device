import { AppError } from '@agent-device/kernel/errors';
import { usage, usageForCommand, usageForUnknownCommand } from './parser/args.ts';
import { formatUnknownCommandMessage } from './parser/command-suggestions.ts';
import { exitAfterFlush, writeStdout } from './process-exit.ts';
import type { resolveCliOptions } from './resolve-cli-options.ts';

export async function exitAfterHelp(
  parsed: ReturnType<typeof resolveCliOptions>,
  isHelpAlias: boolean,
): Promise<never> {
  if (isHelpAlias && parsed.positionals.length > 1) {
    await (
      await import('./failure-output.ts')
    ).printHumanError(new AppError('INVALID_ARGS', 'help accepts at most one command.'));
    return exitAfterFlush(1);
  }
  const helpTarget = isHelpAlias ? parsed.positionals[0] : parsed.command;
  if (!helpTarget) {
    writeStdout(`${await usage()}\n`);
    return exitAfterFlush(0);
  }
  const commandHelp = await usageForCommand(helpTarget);
  if (commandHelp) {
    writeStdout(commandHelp);
    return exitAfterFlush(0);
  }
  await (
    await import('./failure-output.ts')
  ).printHumanError(new AppError('INVALID_ARGS', formatUnknownCommandMessage(helpTarget)));
  writeStdout(await usageForUnknownCommand(helpTarget));
  return exitAfterFlush(1);
}
