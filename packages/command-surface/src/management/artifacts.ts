import { PUBLIC_COMMANDS } from '@agent-device/command-registry/catalog';
import type { CommandSchemaOverride } from '@agent-device/command-registry/command-schema';
import { stringField } from '../command-input.ts';
import { commonInputFromFlags, direct } from '../cli-grammar/common.ts';
import type { CliReader, DaemonWriter } from '../cli-grammar/types.ts';
import { defineCommandFacet } from '../family/types.ts';
import { defineFieldCommandMetadata } from '../field-command-contract.ts';

const artifactsCommandMetadata = defineFieldCommandMetadata(
  'artifacts',
  'List daemon or cloud provider artifacts for an active or completed session. For leased artifacts, pass the producing --lease-id and --run-id.',
  {
    provider: stringField(
      'Cloud provider name, for example browserstack, aws-device-farm, or testmu.',
    ),
    providerSessionId: stringField('Cloud provider session id or ARN.'),
  },
);

const artifactsCliSchema = {
  usageOverride: 'artifacts [provider-session-id]',
  usageFlags: ['provider', 'leaseId', 'runId'],
  positionalArgs: ['provider-session-id?'],
  allowedFlags: ['provider', 'providerSessionId', 'leaseId', 'runId'],
} as const satisfies CommandSchemaOverride;

const artifactsCliReader: CliReader = (positionals, flags) => ({
  ...commonInputFromFlags(flags),
  runId: flags.runId,
  leaseId: flags.leaseId,
  provider: flags.provider,
  providerSessionId: positionals[0] ?? flags.providerSessionId,
});

const artifactsDaemonWriter: DaemonWriter = direct(PUBLIC_COMMANDS.artifacts);

export const artifactsCommandFacet = defineCommandFacet({
  name: 'artifacts',
  effect: 'read',
  text: {
    summary: 'List daemon or cloud provider session artifacts',
    searchHint: 'files video logs download',
  },
  metadata: artifactsCommandMetadata,
  run: (client, input) => client.sessions.artifacts(input),
  cliSchema: artifactsCliSchema,
  cliReader: artifactsCliReader,
  daemonWriter: artifactsDaemonWriter,
});
