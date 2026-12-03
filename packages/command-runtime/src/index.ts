import {
  bindInteractionCommands,
  bindSelectorCommands,
  type BoundInteractionCommands,
  type BoundSelectorCommands,
} from './commands/interaction/runtime/index.ts';
import {
  bindCaptureCommands,
  type BoundCaptureCommands,
} from './commands/capture/runtime/index.ts';
import { createAgentDeviceRuntime } from './command-runtime/runtime-factory.ts';
import type {
  AgentDeviceRuntime,
  AgentDeviceRuntimeConfig,
} from '@agent-device/contracts/runtime-contract';

import type {
  RecordingContactSheetCommandOptions,
  RecordingContactSheetCommandResult,
} from './commands/recording/runtime/contact-sheet.ts';
import type {
  RecordingOverlayCommandOptions,
  RecordingOverlayCommandResult,
} from './commands/recording/runtime/overlay.ts';

/**
 * The in-process executor shares the one construction path with `createAgentDevice`, which also
 * binds the contact-sheet command. This shape binds only capture, selectors and interaction.
 */
export type CommandSurfaceAgentDevice = AgentDeviceRuntime & {
  capture: BoundCaptureCommands;
  selectors: BoundSelectorCommands;
  interactions: BoundInteractionCommands;
};

export function createCommandSurfaceAgentDevice(
  config: AgentDeviceRuntimeConfig,
): CommandSurfaceAgentDevice {
  const runtime = createAgentDeviceRuntime(config);
  return {
    ...runtime,
    capture: bindCaptureCommands(runtime),
    selectors: bindSelectorCommands(runtime),
    interactions: bindInteractionCommands(runtime),
  };
}

export type {
  RecordingContactSheetCommandOptions,
  RecordingContactSheetCommandResult,
} from './commands/recording/runtime/contact-sheet.ts';
export type {
  RecordingOverlayCommandOptions,
  RecordingOverlayCommandResult,
} from './commands/recording/runtime/overlay.ts';
/** Loads the full runtime on demand for the CLI's contact-sheet action. */
export async function executeRecordingContactSheet(
  config: AgentDeviceRuntimeConfig,
  options: RecordingContactSheetCommandOptions,
): Promise<RecordingContactSheetCommandResult> {
  const { createAgentDevice } = await import('./runtime.ts');
  return createAgentDevice(config).recording.contactSheet(options);
}

/** Loads the full runtime on demand for the CLI's overlay action. */
export async function executeRecordingOverlay(
  config: AgentDeviceRuntimeConfig,
  options: RecordingOverlayCommandOptions,
): Promise<RecordingOverlayCommandResult> {
  const { createAgentDevice } = await import('./runtime.ts');
  return createAgentDevice(config).recording.overlay(options);
}
