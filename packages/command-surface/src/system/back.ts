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
  "Back pops the app stack. Android system mode also closes dialogs and modals. On iOS both modes leave sheets and modals open. Use Close or Cancel. On iOS, back presses the navigation bar system back button (identifier BackButton) only when a readable accessibility tree has exactly one hittable one, and succeeds only when the bar count, the back button count, or a back button title then changes; a back button with no title, such as the iPhone Duo's floating one, is confirmed by its bar's title instead, which must hold still before the tap, and a bar that retitles itself can be misread as a pop. Native-only iPhone simulators never swipe: they require one named UIKit back button, verify its destination title, and refuse when it is missing or ambiguous. In runner mode, when no such button can be pressed, the XCTest runner swipes from the left edge (not in a resizable iPadOS 26+ window that does not fill the screen; on an iPad whose app window cannot be resolved, only while the app fills the screen) and succeeds only when the app screen changes. Reason back_swipe_no_change: swipe sent, screen unchanged; details.dismissControls then lists the top-band Back, Close, Cancel, or xmark buttons (never Done or Save) as { selector, label, identifier? }, and the hint names a lone one. Press one by its selector; back expires refs and returns none. Reason back_swipe_unverified: the button was pressed but at most the bar title changed (details.barTitleBefore/barTitleAfter), or the swipe may have navigated: the screen kept changing before it or could not be sampled after it. Reason back_swipe_not_dispatched, or a screen that cannot be sampled before the swipe, means nothing was sent. A left-edge drawer may open instead.";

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
