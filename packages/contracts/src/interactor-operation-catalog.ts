import { ALERT_INTERACTOR_OPERATIONS } from './alert-runtime.ts';
import { APP_EVENT_INTERACTOR_OPERATIONS } from './app-event-runtime.ts';
import { BACK_INTERACTOR_OPERATIONS } from './back-runtime.ts';
import { CLIPBOARD_INTERACTOR_OPERATIONS } from './clipboard-runtime.ts';
import type { InteractorOperationDefinition } from './interactor-operation-binding.ts';
import { KEYBOARD_INTERACTOR_OPERATIONS } from './keyboard-runtime.ts';
import { ORIENTATION_INTERACTOR_OPERATIONS } from './orientation-runtime.ts';
import type { PlatformRuntimeOperations } from './platform-runtime-operations.ts';
import { SETTINGS_INTERACTOR_OPERATIONS } from './settings-runtime.ts';
import {
  LOCK_SCREEN_STATUS_INTERACTOR_OPERATIONS,
  SYSTEM_BUTTON_INTERACTOR_OPERATIONS,
} from './system-button-runtime.ts';
import { TV_REMOTE_INTERACTOR_OPERATIONS } from './tv-remote-runtime.ts';
import type { VoiceOverRuntimeOperations } from './voiceover-runtime.ts';

// Keep the catalog synchronous without loading the VoiceOver runtime on import (ADR 0027).
export const VOICE_OVER_INTERACTOR_OPERATIONS = [
  {
    operation: 'voiceOver',
    label: 'voiceover',
    bind: (signal, resolve) => ({
      voiceOver: async (input) => {
        const { executeVoiceOver } = await import('./voiceover-runtime.ts');
        return executeVoiceOver(signal, resolve, input);
      },
    }),
  },
] as const satisfies readonly InteractorOperationDefinition<VoiceOverRuntimeOperations>[];

/**
 * Every operation whose whole binding is "one fact, one bind call, no owner mechanics in between"
 * — the navigation/keyboard leaves and the system-surface leaves that joined them in Wave 6.
 *
 * Owners can bind the full catalog or pass selected families to the adapters in
 * `interactor-operation-binding.ts`. Only operations their facts admit are bound.
 */
const ALL_FAMILY_OPERATIONS = [
  ...BACK_INTERACTOR_OPERATIONS,
  ...SYSTEM_BUTTON_INTERACTOR_OPERATIONS,
  ...LOCK_SCREEN_STATUS_INTERACTOR_OPERATIONS,
  ...ORIENTATION_INTERACTOR_OPERATIONS,
  ...TV_REMOTE_INTERACTOR_OPERATIONS,
  ...KEYBOARD_INTERACTOR_OPERATIONS,
  ...VOICE_OVER_INTERACTOR_OPERATIONS,
  ...CLIPBOARD_INTERACTOR_OPERATIONS,
  ...APP_EVENT_INTERACTOR_OPERATIONS,
  ...SETTINGS_INTERACTOR_OPERATIONS,
  ...ALERT_INTERACTOR_OPERATIONS,
] as const satisfies readonly InteractorOperationDefinition<PlatformRuntimeOperations>[];

export type CatalogInteractorOperation = (typeof ALL_FAMILY_OPERATIONS)[number]['operation'];

export const INTERACTOR_OPERATIONS: readonly InteractorOperationDefinition<
  Pick<PlatformRuntimeOperations, CatalogInteractorOperation>
>[] = ALL_FAMILY_OPERATIONS;
