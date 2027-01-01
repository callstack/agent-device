import type {
  AppPullOptions,
  AppPushOptions,
  AppTriggerEventOptions,
  JsonObject,
  MediaCommandOptions,
} from '@agent-device/contracts/client';
import { AppError } from '@agent-device/kernel/errors';
import type { CommandSchemaOverride } from '@agent-device/command-registry/command-schema';
import type { CommandResultMap } from '@agent-device/command-registry/command-result';
import { PUBLIC_COMMANDS } from '@agent-device/command-registry/catalog';
import {
  commonInputFromFlags,
  direct,
  readJsonObject,
  requiredString,
} from '../cli-grammar/common.ts';
import type { CliReader, DaemonWriter } from '../cli-grammar/types.ts';
import type { JsonSchema } from '../command-contract.ts';
import {
  constSchema,
  enumField,
  enumSchema,
  jsonSchemaField,
  looseObjectField,
  looseObjectSchema,
  numberSchema,
  objectSchema,
  requiredField,
  stringField,
  stringSchema,
  type CommandField,
} from '../command-input.ts';
import { defineCommandFacet } from '../family/types.ts';
import { defineFieldCommandMetadata } from '../field-command-contract.ts';

/**
 * This family's advertised MCP `outputSchema`s, keyed by daemon command name and projected into
 * the command map by `command-output-schemas.ts`. Non-strict like every other entry: no
 * `additionalProperties: false`, so additive response fields such as `cost` keep validating.
 * No command here carries the post-action observation trait (#1652): each fires and reports a push
 * delivery, an app event or an added photo, not an interaction, so no settle graft applies here.
 */
export const PUSH_MANAGEMENT_COMMAND_OUTPUT_SCHEMAS = {
  // packages/contracts/src/push.ts — discriminated union on public platform.
  push: {
    type: 'object',
    oneOf: [
      objectSchema(
        { platform: constSchema('ios'), bundleId: stringSchema(), message: stringSchema() },
        ['platform', 'bundleId', 'message'],
      ),
      objectSchema(
        {
          platform: constSchema('android'),
          package: stringSchema(),
          action: stringSchema(),
          extrasCount: numberSchema(),
          message: stringSchema(),
        },
        ['platform', 'package', 'action', 'extrasCount', 'message'],
      ),
    ],
  },

  // packages/contracts/src/app-events.ts
  'trigger-app-event': objectSchema(
    {
      event: stringSchema(),
      eventUrl: stringSchema(),
      transport: constSchema('deep-link'),
      message: stringSchema(),
    },
    ['event', 'eventUrl', 'transport', 'message'],
  ),

  // packages/contracts/src/media.ts
  media: objectSchema(
    {
      action: constSchema('add'),
      platform: enumSchema(['ios', 'android']),
      fileName: stringSchema('The name the gallery holds the photo under.'),
      message: stringSchema(),
    },
    ['action', 'platform', 'fileName', 'message'],
  ),
} satisfies Pick<
  Record<keyof CommandResultMap, JsonSchema>,
  'push' | 'trigger-app-event' | 'media'
>;

const pushCommandMetadata = defineFieldCommandMetadata(
  'push',
  'Deliver push notification payloads to an installed app.',
  {
    app: requiredField(stringField()),
    payload: requiredField(
      jsonSchemaField<string | JsonObject>({
        oneOf: [stringSchema(), looseObjectSchema()],
      }),
    ),
  },
);

const triggerAppEventCommandMetadata = defineFieldCommandMetadata(
  'trigger-app-event',
  'Ask the app to handle an app-defined automation or test event, with an optional structured payload. Supported event names and payload shapes are defined by the app.',
  {
    event: requiredField(
      stringField('Name of an app-defined automation or test event the app documents.'),
    ),
    payload: jsonObjectField(
      'Structured payload passed to the event, in the shape the app documents for it.',
    ),
  },
);

const pushCliSchema = {
  listUsageOverride: 'push',
  positionalArgs: ['bundleOrPackage', 'payloadOrJson'],
} as const satisfies CommandSchemaOverride;

const triggerAppEventCliSchema = {
  usageOverride: 'trigger-app-event <event> [payloadJson]',
  listUsageOverride: 'trigger-app-event',
  positionalArgs: ['event', 'payloadJson?'],
} as const satisfies CommandSchemaOverride;

const pushCliReader: CliReader = (positionals, flags) => ({
  ...commonInputFromFlags(flags),
  app: requiredString(positionals[0], 'push requires bundleOrPackage'),
  payload: requiredString(positionals[1], 'push requires payloadOrJson'),
});

const triggerAppEventCliReader: CliReader = (positionals, flags) => ({
  ...commonInputFromFlags(flags),
  event: requiredString(positionals[0], 'trigger-app-event requires event'),
  payload: positionals[1] ? readJsonObject(positionals[1], 'trigger-app-event payload') : undefined,
});

const pushDaemonWriter: DaemonWriter = direct(PUBLIC_COMMANDS.push, (input) =>
  pushPositionals(input as AppPushOptions),
);

const triggerAppEventDaemonWriter: DaemonWriter = direct(PUBLIC_COMMANDS.triggerAppEvent, (input) =>
  triggerEventPositionals(input as AppTriggerEventOptions),
);

const pushCommandFacet = defineCommandFacet({
  name: 'push',
  effect: 'destructive',
  text: {
    summary: 'Deliver a push notification payload',
    searchHint: 'apns fcm',
  },
  metadata: pushCommandMetadata,
  run: (client, input) => client.apps.push(input),
  cliSchema: pushCliSchema,
  cliReader: pushCliReader,
  daemonWriter: pushDaemonWriter,
});

const pullCommandFacet = defineCommandFacet({
  name: 'pull',
  effect: 'read',
  text: { summary: 'Pull a file from an iOS App Group container', searchHint: 'app group file' },
  metadata: defineFieldCommandMetadata(
    'pull',
    'Copy a relative file from an iOS App Group container to a local path. Both physical devices and simulators require `--app <bundle-id>` (or an active session app) to verify App Group membership. Physical devices use CoreDevice (`devicectl device copy from --domain-type appGroupDataContainer`); simulators resolve `<group-id>` via `simctl get_app_container`.',
    {
      remotePath: requiredField(stringField()),
      localPath: requiredField(stringField()),
      appGroup: requiredField(stringField()),
      targetApp: stringField(),
    },
  ),
  run: (client, input) => client.apps.pull(input),
  cliSchema: {
    usageOverride: 'pull <remote-path> <local-path> --app-group <group-id> [--app <bundle-id>]',
    usageFlags: [],
    listUsageOverride: 'pull',
    positionalArgs: ['remote-path', 'local-path'],
    allowedFlags: ['appGroup', 'targetApp'],
    explicitOnlyFlags: ['targetApp'],
  },
  cliReader: (positionals, flags) => ({
    ...commonInputFromFlags(flags),
    remotePath: requiredString(positionals[0], 'pull requires remote-path'),
    localPath: requiredString(positionals[1], 'pull requires local-path'),
    appGroup: requiredString(flags.appGroup, 'pull requires --app-group <group-id>'),
    targetApp: flags.targetApp,
  }),
  daemonWriter: direct(PUBLIC_COMMANDS.pull, (input) => {
    const pull = input as AppPullOptions;
    return [pull.remotePath, pull.localPath];
  }),
});

const triggerAppEventCommandFacet = defineCommandFacet({
  name: 'trigger-app-event',
  effect: 'destructive',
  text: {
    summary: 'Invoke an app-defined automation event',
    searchHint: 'hook',
  },
  metadata: triggerAppEventCommandMetadata,
  run: (client, input) => client.apps.triggerEvent(input),
  cliSchema: triggerAppEventCliSchema,
  cliReader: triggerAppEventCliReader,
  daemonWriter: triggerAppEventDaemonWriter,
});

export const mediaCliReader: CliReader = (positionals, flags) => {
  const [action, path, ...extra] = positionals;
  if (action !== 'add' || !path || extra.length > 0) {
    throw new AppError('INVALID_ARGS', 'media requires: media add <path>');
  }
  return { ...commonInputFromFlags(flags), action, path };
};

export const mediaDaemonWriter: DaemonWriter = direct(PUBLIC_COMMANDS.media, (input) => {
  const { action, path } = input as MediaCommandOptions;
  return [action, path];
});

const mediaCommandFacet = defineCommandFacet({
  name: 'media',
  effect: 'write',
  text: {
    summary: 'Add a photo to the device gallery',
    searchHint: 'image picture camera roll library picker',
    cliDetail:
      'iPhone and iPad simulators, and the main user of Android 11 or newer except Android TV. Adds a new photo on every run and never replaces one.',
  },
  metadata: defineFieldCommandMetadata(
    'media',
    'Add one local JPEG or PNG photo to the gallery of an iPhone or iPad simulator, or of the main user of an Android 11 or newer phone, tablet, or emulator, so the app under test can pick it. The file content decides whether it is a photo, not its name. It never replaces a photo: on Android it gets a random id in its name, and the result names the stored file. A remote daemon receives the file as an upload. Physical iPhones, TVs, Apple Watch, desktops, web targets, and hosted provider devices other than Limrun refuse this command.',
    {
      action: requiredField(enumField(['add'], 'add puts the photo in the gallery.')),
      path: requiredField(stringField('Path of the JPEG or PNG file on this computer.')),
    },
  ),
  run: (client, input) => client.command.media(input),
  cliSchema: {
    usageOverride: 'media add <path>',
    listUsageOverride: 'media add <path>',
    positionalArgs: ['add', 'path'],
  },
  cliReader: mediaCliReader,
  daemonWriter: mediaDaemonWriter,
});

const micCommandFacet = defineCommandFacet({
  name: 'mic',
  effect: 'destructive',
  text: {
    summary: 'Play an audio file through the iOS Simulator microphone',
    searchHint: 'microphone speech sound recording',
  },
  metadata: defineFieldCommandMetadata(
    'mic',
    'Play one local audio file (up to 30 seconds) after open with voice set to true. Start listening in the test app first.',
    {
      action: requiredField(enumField(['play'], 'play sends the file to the microphone.')),
      path: requiredField(stringField('Local audio file path.')),
    },
  ),
  run: (client, input) => client.apps.mic(input),
  cliSchema: { usageOverride: 'mic play <file>', positionalArgs: ['play', 'file'] },
  cliReader: ([action, path], flags) => ({
    ...commonInputFromFlags(flags),
    action: requiredString(action, 'Use mic play <file>.'),
    path: requiredString(path, 'Use mic play <file>.'),
  }),
  daemonWriter: direct(PUBLIC_COMMANDS.mic, (input) => [
    requiredString(input.action, 'Use mic play <file>.'),
    requiredString(input.path, 'Use mic play <file>.'),
  ]),
});

export const pushManagementCommandFacets = [
  pushCommandFacet,
  pullCommandFacet,
  mediaCommandFacet,
  micCommandFacet,
  triggerAppEventCommandFacet,
] as const;

function pushPositionals(input: AppPushOptions): string[] {
  return [
    input.app,
    typeof input.payload === 'string' ? input.payload : JSON.stringify(input.payload),
  ];
}

function triggerEventPositionals(input: AppTriggerEventOptions): string[] {
  return [input.event, ...(input.payload ? [JSON.stringify(input.payload)] : [])];
}

function jsonObjectField(description?: string): CommandField<JsonObject> {
  return looseObjectField(description) as CommandField<JsonObject>;
}
