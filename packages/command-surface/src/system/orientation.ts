import { ORIENTATION_REQUESTS, parseOrientationRequest } from '@agent-device/contracts/device';
import type { CommandSchemaOverride } from '@agent-device/command-registry/command-schema';
import { commonInputFromFlags, direct, requiredDaemonString } from '../cli-grammar/common.ts';
import type { CliReader, DaemonWriter } from '../cli-grammar/types.ts';
import { enumField, requiredField } from '../command-input.ts';
import { defineCommandFacet } from '../family/types.ts';
import { defineFieldCommandMetadata } from '../field-command-contract.ts';

const ORIENTATION_COMMAND_NAME = 'orientation';

const orientationCommandDescription =
  'Set device orientation on iOS and Android. auto hands rotation back to the sensor on ADB-backed Android (local and Limrun); other backends refuse it. In default and scoped sets, a confirmed multi-panel iPhone Duo uses the fold helper. Other simulators use the runner by default. Native-only iPhones and the Duo support portrait and both landscape directions. The lit panel must confirm the rotation or the command fails with orientation-unverified. An unreadable final panel table gives orientation-panel-table-unavailable.';

const orientationCommandMetadata = defineFieldCommandMetadata(
  ORIENTATION_COMMAND_NAME,
  orientationCommandDescription,
  {
    orientation: requiredField(enumField(ORIENTATION_REQUESTS)),
  },
);

const orientationCliSchema = {
  usageOverride: `orientation <${ORIENTATION_REQUESTS.join('|')}>`,
  positionalArgs: ['orientation'],
} as const satisfies CommandSchemaOverride;

export const orientationCliReader: CliReader = (positionals, flags) => ({
  ...commonInputFromFlags(flags),
  orientation: parseOrientationRequest(positionals[0]),
});

export const orientationDaemonWriter: DaemonWriter = direct(ORIENTATION_COMMAND_NAME, (input) => [
  requiredDaemonString(input.orientation, 'orientation requires orientation'),
]);

export const orientationCommandFacet = defineCommandFacet({
  name: ORIENTATION_COMMAND_NAME,
  effect: 'write',
  text: {
    summary: 'Set device orientation',
    searchHint: 'rotate landscape',
  },
  metadata: orientationCommandMetadata,
  run: (client, input) => client.command.orientation(input),
  cliSchema: orientationCliSchema,
  cliReader: orientationCliReader,
  daemonWriter: orientationDaemonWriter,
});
