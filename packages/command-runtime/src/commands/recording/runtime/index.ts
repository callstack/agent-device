import type { BoundOf, RuntimeCommand } from '../../runtime-types.ts';
import {
  contactSheetCommand,
  type RecordingContactSheetCommandOptions,
  type RecordingContactSheetCommandResult,
} from './contact-sheet.ts';
import {
  overlayCommand,
  type RecordingOverlayCommandOptions,
  type RecordingOverlayCommandResult,
} from './overlay.ts';

export type RecordingCommands = {
  contactSheet: RuntimeCommand<
    RecordingContactSheetCommandOptions,
    RecordingContactSheetCommandResult
  >;
  overlay: RuntimeCommand<RecordingOverlayCommandOptions, RecordingOverlayCommandResult>;
};

export type BoundRecordingCommands = BoundOf<RecordingCommands>;

export const recordingCommands: RecordingCommands = {
  contactSheet: contactSheetCommand,
  overlay: overlayCommand,
};
