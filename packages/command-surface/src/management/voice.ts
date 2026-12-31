import { PUBLIC_COMMANDS } from '@agent-device/command-registry/catalog';
import { commonInputFromFlags, direct, requiredString } from '../cli-grammar/common.ts';
import { enumField, requiredField, stringField } from '../command-input.ts';
import { defineCommandFacet } from '../family/types.ts';
import { defineFieldCommandMetadata } from '../field-command-contract.ts';

export const micCommandFacet = defineCommandFacet({
  name: 'mic',
  effect: 'destructive',
  text: {
    summary: 'Play an audio file through the iOS Simulator microphone',
    searchHint: 'voice input',
  },
  metadata: defineFieldCommandMetadata(
    'mic',
    'Play one local audio file (up to 30 seconds) after open --voice. Start listening in the test app first.',
    {
      action: requiredField(enumField(['play'] as const)),
      path: requiredField(stringField('Local audio file path.')),
    },
  ),
  run: (client, input) => client.apps.mic(input),
  cliSchema: { usageOverride: 'mic play <file>', positionalArgs: ['play', 'file'] },
  cliReader: ([action, path], flags) => ({
    ...commonInputFromFlags(flags),
    action: requiredString(action, 'Use mic play <file>.'),
    path: requiredString(path, 'Use mic play <file>.'),
  }),
  daemonWriter: direct(PUBLIC_COMMANDS.mic, (input) => [
    requiredString(input.action, 'Use mic play <file>.'),
    requiredString(input.path, 'Use mic play <file>.'),
  ]),
});
