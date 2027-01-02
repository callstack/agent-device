import { type BackMode, BACK_MODES } from '@agent-device/contracts/back-mode';
import type { CommandSchemaOverride } from '@agent-device/command-registry/command-schema';
import { commonInputFromFlags, request } from '../cli-grammar/common.ts';
import type { CliReader, DaemonWriter } from '../cli-grammar/types.ts';
import { enumField } from '../command-input.ts';
import { defineCommandFacet } from '../family/types.ts';
import { defineFieldCommandMetadata } from '../field-command-contract.ts';
import {
  postActionObservationCliFlags,
  postActionObservationFields,
} from '../post-action-observation-grammar.ts';

const BACK_COMMAND_NAME = 'back';

const backCommandDescription =
  "Navigate back in the app (--in-app) or use platform navigation (--system). Android system back also closes dialogs and modals. On iOS both modes pop the navigation stack. Use Close or Cancel for a modal or sheet. iOS requires exactly one hittable system back button (identifier BackButton) in a readable navigation bar. A changed bar count, button count or button title confirms a pop. For an unlabeled button, the bar title must stay stable before the tap and change afterward. A retitle can mimic a pop. Without a unique hittable button, native-only iPhone simulators refuse. Only the XCTest runner can swipe from the left edge (not in a resizable iPadOS 26+ window that does not fill the screen; on an iPad whose app window cannot be resolved, only while the app fills the screen) and succeeds only when the app screen changes. Reason back_swipe_no_change: swipe sent, screen unchanged; details.dismissControls then lists the top-band Back, Close, Cancel, or xmark buttons (never Done or Save) as { selector, label, identifier? }, and the hint names a lone one. Press one by its selector; back expires refs and returns none. Reason back_swipe_unverified: the button was pressed but at most the bar title changed (details.barTitleBefore/barTitleAfter), or the swipe may have navigated: the screen kept changing before it or could not be sampled after it. Reason back_swipe_not_dispatched, or a screen that cannot be sampled before the swipe, means nothing was sent. A left-edge drawer may open instead.";

const backCommandMetadata = defineFieldCommandMetadata(BACK_COMMAND_NAME, backCommandDescription, {
  mode: enumField(BACK_MODES),
  ...postActionObservationFields(BACK_COMMAND_NAME),
});

const backCliSchema = {
  usageOverride: 'back [--in-app|--system] [--settle]',
  usageFlags: [],
  allowedFlags: ['backMode', ...postActionObservationCliFlags(BACK_COMMAND_NAME)],
} as const satisfies CommandSchemaOverride;

export const backCliReader: CliReader = (_positionals, flags) => ({
  ...commonInputFromFlags(flags),
  mode: flags.backMode,
});

export const backDaemonWriter: DaemonWriter = (input) =>
  request(BACK_COMMAND_NAME, [], {
    ...input,
    backMode: readBackMode(input.mode),
  });

export const backCommandFacet = defineCommandFacet({
  name: BACK_COMMAND_NAME,
  effect: 'write',
  text: {
    summary: 'Navigate back in the app or system',
    searchHint: 'previous return dismiss',
  },
  metadata: backCommandMetadata,
  run: (client, input) => client.command.back(input),
  cliSchema: backCliSchema,
  cliReader: backCliReader,
  daemonWriter: backDaemonWriter,
});

function readBackMode(value: unknown): BackMode | undefined {
  return value === 'in-app' || value === 'system' ? value : undefined;
}
