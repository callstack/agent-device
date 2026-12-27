import { expect, test } from 'vitest';
import type { CliFlags } from '@agent-device/contracts/command';
import { readCliBatchStepsJson } from '../batch/batch-steps.ts';
import { readInputFromCli } from '../cli-grammar/registry.ts';
import { assertCommandPositionalArity, prepareDaemonCommandRequest } from '../index.ts';

const host = { env: {}, cwd: '/workspace' };
const flags: CliFlags = { json: false, help: false, version: false };

test('VoiceOver projects its session and no positionals to the daemon', async () => {
  const cliInput = readInputFromCli('voiceover', [], { ...flags, session: 'screen-reader' });
  const request = await prepareDaemonCommandRequest('voiceover', cliInput, host);
  expect(request).toMatchObject({
    command: 'voiceover',
    positionals: [],
    options: { session: 'screen-reader' },
  });
});

test('a structured VoiceOver batch step uses the same daemon grammar', async () => {
  const steps = readCliBatchStepsJson('[{"command":"voiceover","input":{}}]');
  const cliInput = readInputFromCli('batch', [], { ...flags, batchSteps: steps });
  await expect(prepareDaemonCommandRequest('batch', cliInput, host)).resolves.toMatchObject({
    options: {
      batchSteps: [{ command: 'voiceover', positionals: [] }],
    },
  });
});

test('VoiceOver rejects CLI positionals and batch action fields', () => {
  expect(() => assertCommandPositionalArity('voiceover', ['next'])).toThrow(
    expect.objectContaining({ code: 'INVALID_ARGS' }),
  );
  expect(() =>
    readCliBatchStepsJson('[{"command":"voiceover","input":{"action":"next"}}]'),
  ).toThrow(expect.objectContaining({ code: 'INVALID_ARGS' }));
});
