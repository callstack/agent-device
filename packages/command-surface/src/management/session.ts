import { AppError } from '@agent-device/kernel/errors';
import type { CommandSchemaOverride } from '@agent-device/command-registry/command-schema';
import { booleanField, enumField, stringField } from '../command-input.ts';
import { commonInputFromFlags } from '../cli-grammar/common.ts';
import type { CliReader } from '../cli-grammar/types.ts';
import { defineCommandFacet } from '../family/types.ts';
import { defineFieldCommandMetadata } from '../field-command-contract.ts';

const sessionCommandMetadata = defineFieldCommandMetadata(
  'session',
  'List active sessions, print the effective daemon state directory, or publish an armed open-to-destination script without closing its session',
  {
    action: enumField(
      ['list', 'state-dir', 'save-script'],
      'list shows the sessions visible to the request scope; a leased session appears only when the request sends its lease id; state-dir prints the daemon state directory; save-script publishes an armed recording without teardown.',
    ),
    path: stringField('Optional .ad output path for save-script.'),
    force: booleanField('Atomically replace an existing save-script target.'),
  },
);

const sessionCliSchema = {
  usageOverride: 'session list | session state-dir | session save-script [path] [--force]',
  usageFlags: [],
  listUsageOverride: 'session',
  positionalArgs: ['list|state-dir|save-script?', 'path?'],
  allowedFlags: ['force'],
  flagsByAction: { list: [], 'state-dir': [], 'save-script': ['force'] },
  flagDescriptionOverrides: {
    force: 'Overwrite an existing --save-script target instead of refusing',
  },
} as const satisfies CommandSchemaOverride;

const sessionCliReader: CliReader = (positionals, flags) => ({
  ...commonInputFromFlags(flags),
  action: readSessionAction(positionals[0]),
  path: positionals[1],
  force: flags.force,
});

export const sessionCommandFacet = defineCommandFacet({
  name: 'session',
  effect: 'destructive',
  text: {
    summary: 'List sessions, show the state dir, or publish a script',
    searchHint: 'current running inspect',
  },
  metadata: sessionCommandMetadata,
  run: async (client, { action, path, force, ...input }) => {
    const effectiveAction = action ?? 'list';
    assertSessionActionOptions(effectiveAction, path, force);
    if (effectiveAction === 'state-dir') {
      return { stateDir: await client.sessions.stateDir(input) };
    }
    if (effectiveAction === 'save-script') {
      return await client.sessions.saveScript({ ...input, path, force });
    }
    return { sessions: await client.sessions.list(input) };
  },
  cliSchema: sessionCliSchema,
  cliReader: sessionCliReader,
});

function readSessionAction(value: string | undefined): 'list' | 'state-dir' | 'save-script' {
  const action = value ?? 'list';
  if (action === 'list') return action;
  if (action === 'state-dir') return action;
  if (action === 'save-script') return action;
  throw new AppError('INVALID_ARGS', 'session only supports list, state-dir, or save-script');
}

function assertSessionActionOptions(
  action: 'list' | 'state-dir' | 'save-script',
  path: string | undefined,
  force: boolean | undefined,
): void {
  if (action === 'save-script') return;
  if (path === undefined && force !== true) return;
  throw new AppError(
    'INVALID_ARGS',
    `session ${action} does not accept a path or --force; use session save-script [path] [--force] to publish a recording.`,
  );
}
