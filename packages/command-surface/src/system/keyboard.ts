import type { KeyboardCommandOptions } from '@agent-device/contracts/client';
import { KEYBOARD_PRESS_NAMED_KEYS, readKeyboardPress } from '@agent-device/contracts/command';
import { AppError } from '@agent-device/kernel/errors';
import type { CommandSchemaOverride } from '@agent-device/command-registry/command-schema';
import { commonInputFromFlags, optionalString, request } from '../cli-grammar/common.ts';
import type { CliReader, DaemonWriter } from '../cli-grammar/types.ts';
import type { JsonSchema } from '../command-contract.ts';
import {
  constSchema,
  enumField,
  enumSchema,
  optionField,
  readFieldInput,
  stringField,
} from '../command-input.ts';
import { defineCommandFacet } from '../family/types.ts';
import { defineFieldCommandMetadata } from '../field-command-contract.ts';

const KEYBOARD_COMMAND_NAME = 'keyboard';

const KEYBOARD_ACTIONS_WITHOUT_KEY = ['status', 'dismiss', 'enter', 'return'] as const;
const KEYBOARD_METADATA_ACTION_VALUES = [...KEYBOARD_ACTIONS_WITHOUT_KEY, 'press'] as const;

const keyboardCommandDescription =
  'status (alias get) reads the keyboard state; a visible keyboard reports returnKey and its label. Unreadable Apple keyboard state reports OBSERVATION_UNAVAILABLE. Enter (alias return) sends Return to the focused input; it may submit, move focus, or insert a newline, and unconfirmed delivery reports keyboard_return_unavailable with dispatched: unknown (Return may have landed). In experimental native-only iPhone sessions, status reads visibility only. Enter sends Return once to a uniquely identified focused plain or secure field. Verify submission in the app. Dismiss leaves a hidden keyboard alone. Native-only iPhone sessions require a uniquely identified focused field and a live keyboard key. They send Eject once and verify that the keyboard hides. The iOS runner refuses visible dismissal with keyboard_dismiss_unavailable. On the runner, when Return would submit or finish the edit (search, go, done, send), that refusal names keyboard enter. Press the visible Hide Keyboard key (snapshot text can fold keyboard keys away; snapshot JSON lists every keyboard key) or an app control that ends editing, or gesture pan down from the scrollable content with interactive dismissal, and verify with status. Android dismiss sends platform dismissal.';

const keyboardPressDescription = `The press action sends one printable ASCII key or a named key (${KEYBOARD_PRESS_NAMED_KEYS.join(', ')}) with optional modifiers to the open iPhone or iPad app through the native runner. Open the app first. If keyboard_press_unverified reports dispatch as unknown, check the app before retrying.`;

const keyboardFields = {
  action: enumField(KEYBOARD_METADATA_ACTION_VALUES),
  key: stringField('One hardware key. Required for press.'),
  modifiers: optionField('modifiers'),
};

const keyboardFieldMetadata = defineFieldCommandMetadata(
  KEYBOARD_COMMAND_NAME,
  `${keyboardCommandDescription} ${keyboardPressDescription}`,
  keyboardFields,
  {
    readInput: (input) => {
      const { action, key, modifiers, ...common } = readFieldInput(input, keyboardFields);
      return { ...common, ...readKeyboardCommandInput(action, key, modifiers) };
    },
  },
);

const keyboardInputSchema: JsonSchema = {
  ...keyboardFieldMetadata.inputSchema,
  oneOf: [
    { properties: { action: constSchema('press') }, required: ['action', 'key'] },
    {
      properties: {
        action: enumSchema(KEYBOARD_ACTIONS_WITHOUT_KEY),
        key: { not: { type: 'string' } },
        modifiers: { not: { type: 'string' } },
      },
    },
  ],
};

const keyboardCommandMetadata = { ...keyboardFieldMetadata, inputSchema: keyboardInputSchema };

const keyboardCliSchema = {
  usageOverride: 'keyboard [status|get|dismiss|enter|return] | keyboard press <key>',
  positionalArgs: ['action?', 'key?'],
  allowedFlags: ['modifiers'],
} as const satisfies CommandSchemaOverride;

export const keyboardCliReader: CliReader = (positionals, flags) => {
  if (positionals.length > 2) {
    throw new AppError('INVALID_ARGS', 'keyboard press accepts exactly one key argument.');
  }
  return {
    ...commonInputFromFlags(flags),
    ...readKeyboardCommandInput(positionals[0], positionals[1], flags.modifiers),
  };
};

export const keyboardDaemonWriter: DaemonWriter = (input) => {
  const keyboard = readKeyboardCommandInput(input.action, input.key, input.modifiers);
  return request(
    KEYBOARD_COMMAND_NAME,
    [...optionalString(keyboard.action), ...optionalString(keyboard.key)],
    { ...input, ...keyboard },
  );
};

export const keyboardCommandFacet = defineCommandFacet({
  name: KEYBOARD_COMMAND_NAME,
  effect: 'destructive',
  text: {
    summary: 'Inspect, press, or dismiss the device keyboard',
    cliDetail:
      'For example, run keyboard press f --modifiers command or keyboard press z --modifiers command,shift. Native-only iPhone simulators accept named keys without modifiers in a focused field.',
    searchHint: 'ime gboard shortcut',
  },
  metadata: keyboardCommandMetadata,
  run: (client, input) => client.command.keyboard(input as KeyboardCommandOptions),
  cliSchema: keyboardCliSchema,
  cliReader: keyboardCliReader,
  daemonWriter: keyboardDaemonWriter,
});

function readKeyboardCommandInput(
  rawAction: string | undefined,
  key: unknown,
  modifiers: unknown,
): Pick<KeyboardCommandOptions, 'action' | 'key' | 'modifiers'> {
  const action = readKeyboardAction(rawAction);
  if (action === 'press') {
    const press = readKeyboardPress(key, modifiers);
    return {
      action,
      key: press.key,
      ...(modifiers === undefined ? {} : { modifiers: press.modifiers.join(',') }),
    };
  }
  if (key !== undefined) {
    throw new AppError('INVALID_ARGS', 'keyboard accepts at most one action argument.');
  }
  if (modifiers !== undefined) {
    throw new AppError('INVALID_ARGS', '--modifiers requires keyboard press.');
  }
  return action === undefined ? {} : { action };
}

function readKeyboardAction(
  value: string | undefined,
): (typeof KEYBOARD_METADATA_ACTION_VALUES)[number] | undefined {
  const action = value?.toLowerCase();
  if (action === 'get') return 'status';
  if (action === undefined) return undefined;
  const known = KEYBOARD_METADATA_ACTION_VALUES.find((name) => name === action);
  if (known) return known;
  throw new AppError(
    'INVALID_ARGS',
    'keyboard action must be status, get, dismiss, enter, return, or press.',
  );
}
