import { PUBLIC_COMMANDS } from '@agent-device/command-registry/catalog';
import { SNAPSHOT_FLAGS } from '@agent-device/command-registry/flag-groups';
import type { CommandResultMap } from '@agent-device/command-registry/command-result';
import type { CommandSchemaOverride } from '@agent-device/command-registry/command-schema';
import type { FlagKey } from '@agent-device/command-registry/flag-types';
import { AppError } from '@agent-device/kernel/errors';
import {
  booleanField,
  booleanSchema,
  constSchema,
  enumSchema,
  snapshotDepthField,
  jsonSchemaField,
  numberSchema,
  objectSchema,
  requiredField,
  stringArraySchema,
  stringField,
  stringSchema,
} from '../command-input.ts';
import { commonInputFromFlags, direct, requiredDaemonString } from '../cli-grammar/common.ts';
import type { CliReader, DaemonWriter } from '../cli-grammar/types.ts';
import type { JsonSchema } from '../command-contract.ts';
import { defineCommandFacet } from '../family/types.ts';
import { defineFieldCommandMetadata } from '../field-command-contract.ts';

const DIFF_COMMAND_NAME = 'diff';

/**
 * This family's advertised MCP `outputSchema`, keyed by daemon command name and projected into
 * the command map by `command-output-schemas.ts`. Non-strict like every other entry: no
 * `additionalProperties: false`, so additive response fields keep validating. `diff` does not
 * carry the post-action observation trait (#1652): it reports a snapshot comparison, not an
 * interaction, so no settle-graft copy applies here.
 */
export const DIFF_COMMAND_OUTPUT_SCHEMAS = {
  // packages/contracts/src/diff.ts — the public Node command accepts snapshot diffs.
  diff: objectSchema(
    {
      mode: constSchema('snapshot'),
      baselineInitialized: booleanSchema(),
      summary: objectSchema(
        {
          additions: numberSchema(),
          removals: numberSchema(),
          unchanged: numberSchema(),
        },
        ['additions', 'removals', 'unchanged'],
      ),
      lines: {
        type: 'array',
        items: objectSchema(
          {
            kind: enumSchema(['added', 'removed', 'unchanged']),
            text: stringSchema(),
            ref: stringSchema(),
          },
          ['kind', 'text'],
        ),
      },
      warnings: stringArraySchema(),
    },
    ['mode', 'baselineInitialized', 'summary', 'lines'],
  ),
} satisfies Pick<Record<keyof CommandResultMap, JsonSchema>, 'diff'>;

const diffCommandDescription =
  'Compare accessibility snapshots or screenshots to identify UI changes. Snapshot comparisons use the session baseline and take no file arguments. They report semantic tree changes. Screenshot comparisons report pixel differences.';

const diffCommandMetadata = defineFieldCommandMetadata(DIFF_COMMAND_NAME, diffCommandDescription, {
  kind: requiredField(jsonSchemaField<'snapshot'>({ type: 'string', const: 'snapshot' })),
  interactiveOnly: booleanField(),
  depth: snapshotDepthField(),
  scope: stringField(),
  raw: booleanField(),
});

/**
 * Which `diff` action reads which option. `diff snapshot` reads only the snapshot view options its
 * daemon route forwards; `diff screenshot` compares images on the client and reads only its own.
 */
const DIFF_FLAGS_BY_ACTION: Readonly<Record<string, readonly FlagKey[]>> = {
  snapshot: SNAPSHOT_FLAGS,
  screenshot: ['baseline', 'threshold', 'out', 'overlayRefs', 'screenshotScreenMask'],
};

const diffCliSchema = {
  usageOverride:
    'diff snapshot [-i] [-d <depth>] [-s <scope>] [--raw] | diff screenshot --baseline <path> [current.png] [--out <diff.png>] [--threshold <0-1>] [--overlay-refs] [--screen-mask <black>]',
  usageFlags: [],
  positionalArgs: ['kind', 'current?'],
  flagsByAction: DIFF_FLAGS_BY_ACTION,
  allowedFlags: [...new Set(Object.values(DIFF_FLAGS_BY_ACTION).flat())],
} as const satisfies CommandSchemaOverride;

export const diffCliReader: CliReader = (positionals, flags) => {
  if (positionals[0] !== 'snapshot') {
    throw new AppError('INVALID_ARGS', 'Only diff snapshot is available through this parser.');
  }
  if (positionals.length > 1) {
    throw new AppError(
      'INVALID_ARGS',
      'diff snapshot uses the session baseline. Remove the extra positional argument.',
    );
  }
  return {
    ...commonInputFromFlags(flags),
    kind: 'snapshot',
    interactiveOnly: flags.snapshotInteractiveOnly,
    depth: flags.snapshotDepth,
    scope: flags.snapshotScope,
    raw: flags.snapshotRaw,
  };
};

const diffDaemonWriter: DaemonWriter = direct(PUBLIC_COMMANDS.diff, (input) => [
  requiredDaemonString(input.kind, 'diff requires kind'),
]);

export const diffCommandFacet = defineCommandFacet({
  name: DIFF_COMMAND_NAME,
  effect: 'write',
  text: {
    summary: 'Diff snapshot or screenshot',
    searchHint: 'visual regression',
    cliDetail:
      'For screenshot comparisons, choose an --out path that keeps the diff and its current overlay separate from both input images. ' +
      'Snapshot comparisons report text changes, including when [covered] or [unmeasured] appears or disappears. Only screenshot comparisons write a diff PNG with --out. Screenshot --threshold is a per-pixel RGB tolerance: 0 requires exact colors and 1 ignores color differences; the current image scales proportionally to the baseline width and aligns top-left. Scaled height rounds to the nearest pixel (minimum 1). Extra or missing bottom rows always count as differences, even at threshold 1. The originals remain unchanged. When dimensions differ, normalization metadata reports original, scaled and compared sizes; region coordinates use comparison pixels. Both screenshot inputs are decoded from their bytes, so a baseline or current image may be PNG or JPEG, and the diff image is always PNG. JPEG is lossy, so keep --threshold above 0 whenever either input is JPEG. Live iOS simulator screenshot diffs normalize status-bar chrome by default; use screenshot --normalize-status-bar when capturing reusable baselines. Use --screen-mask black for a live iOS simulator capture with a black screen outline, and use the same option when creating its baseline. --screen-mask is refused when current.png is supplied; saved images are compared unchanged.',
  },
  metadata: diffCommandMetadata,
  run: (client, input) => client.capture.diff(input),
  cliSchema: diffCliSchema,
  cliReader: diffCliReader,
  daemonWriter: diffDaemonWriter,
});
