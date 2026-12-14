import { readFileSync, statSync } from 'node:fs';
import { AppError } from '@agent-device/kernel/errors';
import { PUBLIC_COMMANDS } from '@agent-device/command-registry/catalog';
import { commonInputFromFlags, direct, requiredString } from '../cli-grammar/common.ts';
import { requiredField, stringField } from '../command-input.ts';
import { defineCommandFacet } from '../family/types.ts';
import { defineFieldCommandMetadata } from '../field-command-contract.ts';

function readFixture(path: string) {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > 512 * 1024)
      throw new AppError('INVALID_ARGS', 'Expected a WAV file up to 512 KiB.');
    return readFileSync(path).toString('base64');
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError('INVALID_ARGS', 'Cannot read WAV fixture.');
  }
}
const speak = defineCommandFacet({
  name: 'speak',
  effect: 'destructive',
  text: {
    summary: 'Send speech to an iOS Simulator app',
    searchHint: 'voice microphone text to speech',
  },
  metadata: defineFieldCommandMetadata(
    'speak',
    'Send synthesized speech to the local iOS Simulator microphone after opening the app with voice enabled. Start listening in the app first.',
    { text: requiredField(stringField('Phrase to speak, up to 500 characters.')) },
  ),
  run: (client, input) => client.apps.speak(input),
  cliSchema: { usageOverride: 'speak <text>', positionalArgs: ['text'] },
  cliReader: ([text], flags) => ({
    ...commonInputFromFlags(flags),
    text: requiredString(text, 'speak requires a quoted phrase'),
  }),
  daemonWriter: direct(PUBLIC_COMMANDS.speak, (input) => [
    requiredString(input.text, 'speak requires text'),
  ]),
});
const injectAudio = defineCommandFacet({
  name: 'inject-audio',
  effect: 'destructive',
  text: {
    summary: 'Send a WAV file to an iOS Simulator app',
    searchHint: 'voice microphone recording',
  },
  metadata: defineFieldCommandMetadata(
    'inject-audio',
    'Play WAV audio into a listening iOS Simulator app after opening the app with voice enabled.',
    {
      audioBase64: requiredField(
        stringField('Base64-encoded WAV bytes, up to 512 KiB before encoding.'),
      ),
    },
  ),
  run: (client, input) => client.apps.injectAudio(input),
  cliSchema: { usageOverride: 'inject-audio <file.wav>', positionalArgs: ['file.wav'] },
  cliReader: ([path], flags) => ({
    ...commonInputFromFlags(flags),
    audioBase64: readFixture(requiredString(path, 'inject-audio requires a WAV file')),
  }),
  daemonWriter: direct(PUBLIC_COMMANDS.injectAudio, (input) => [
    requiredString(input.audioBase64, 'inject-audio requires audioBase64'),
  ]),
});
export const voiceFacets = [speak, injectAudio] as const;
