import type {
  AudioOptions,
  EventsOptions,
  LogsOptions,
  NetworkOptions,
} from '@agent-device/contracts/client';
import { NETWORK_INCLUDE_MODES, type NetworkIncludeMode } from '@agent-device/kernel/contracts';
import { AppError } from '@agent-device/kernel/errors';
import { parseStringMember } from './string-enum.ts';
import type { CommandSchemaOverride } from '@agent-device/command-registry/command-schema';
import { defineCommandFacet, defineCommandFamilyFromFacets } from '../family/types.ts';
import { booleanField, enumField, integerField, stringField } from '../command-input.ts';
import { defineFieldCommandMetadata } from '../field-command-contract.ts';
import { LOG_ACTION_VALUES, type LogAction } from '@agent-device/contracts/observability';
import {
  commonInputFromFlags,
  direct,
  optionalCliNumber,
  optionalNumber,
  optionalString,
  request,
} from '../cli-grammar/common.ts';
import type { CliReader, DaemonWriter } from '../cli-grammar/types.ts';

const LOGS_COMMAND_NAME = 'logs';
const EVENTS_COMMAND_NAME = 'events';
const NETWORK_COMMAND_NAME = 'network';
const AUDIO_COMMAND_NAME = 'audio';
const NETWORK_ACTION_VALUES = ['dump', 'log'] as const;
const AUDIO_ACTION_VALUES = ['probe'] as const;
const AUDIO_PROBE_ACTION_VALUES = ['start', 'status', 'stop'] as const;

const logsCommandDescription =
  'Session app log info, start/stop streaming, diagnostics, markers, and paged reads of the log lines. On iOS physical devices, starting the stream relaunches the session app and reports relaunched: true, and stopping the stream ends the app.';
const eventsCommandDescription =
  'Read paged events for an active session. Start with a fresh cursor after you close and reopen it.';
const networkCommandDescription =
  'Dump recent HTTP(s) traffic from the live Limrun tunnel capture when one runs, else from the session app log, or from the request history on web';
const audioCommandDescription =
  'Measure browser or host-rendered simulator/emulator audio as compact dBFS buckets. Probe actions start sampling, report its status, or stop sampling.';

export const logsCommandMetadata = defineFieldCommandMetadata(
  LOGS_COMMAND_NAME,
  logsCommandDescription,
  {
    action: enumField(LOG_ACTION_VALUES),
    message: stringField(),
    restart: booleanField(),
    limit: integerField('logs read: the most entries to return.'),
    cursor: stringField('logs read: a cursor an earlier logs command returned.'),
  },
);

export const eventsCommandMetadata = defineFieldCommandMetadata(
  EVENTS_COMMAND_NAME,
  eventsCommandDescription,
  {
    limit: integerField(),
    cursor: stringField(),
  },
);

export const networkCommandMetadata = defineFieldCommandMetadata(
  NETWORK_COMMAND_NAME,
  networkCommandDescription,
  {
    action: enumField(NETWORK_ACTION_VALUES),
    limit: integerField(),
    include: enumField(NETWORK_INCLUDE_MODES),
  },
);

export const audioCommandMetadata = defineFieldCommandMetadata(
  AUDIO_COMMAND_NAME,
  audioCommandDescription,
  {
    action: enumField(AUDIO_ACTION_VALUES),
    probeAction: enumField(AUDIO_PROBE_ACTION_VALUES),
    durationMs: integerField('Probe duration in milliseconds.'),
    bucketMs: integerField('Audio level bucket size in milliseconds.'),
  },
);

const logsCliSchema = {
  usageOverride:
    'logs path | logs start | logs stop | logs clear [--restart] | logs doctor | logs mark [message...] | logs read [limit] [cursor]',
  usageFlags: [],
  positionalArgs: ['path|start|stop|clear|doctor|mark|read', 'message?'],
  allowsExtraPositionals: true,
  allowedFlags: ['restart'],
  flagsByAction: {
    path: [],
    start: [],
    stop: [],
    clear: ['restart'],
    doctor: [],
    mark: [],
    read: [],
  },
} as const satisfies CommandSchemaOverride;

const eventsCliSchema = {
  usageOverride: 'events [limit] [cursor]',
  listUsageOverride: 'events',
  positionalArgs: ['limit?', 'cursor?'],
} as const satisfies CommandSchemaOverride;

const networkCliSchema = {
  usageOverride:
    'network dump [limit] [summary|headers|body|all] [--include summary|headers|body|all] | network log [limit] [summary|headers|body|all] [--include summary|headers|body|all]',
  usageFlags: [],
  listUsageOverride: 'network',
  positionalArgs: ['dump|log', 'limit?', 'include?'],
  allowedFlags: ['networkInclude'],
} as const satisfies CommandSchemaOverride;

const audioCliSchema = {
  usageOverride:
    'audio probe start [durationSeconds] [bucketMs] | audio probe status | audio probe stop',
  listUsageOverride: 'audio',
  positionalArgs: ['probe', 'start|status|stop', 'durationSeconds?', 'bucketMs?'],
} as const satisfies CommandSchemaOverride;

export const logsCliReader: CliReader = (positionals, flags) => {
  const action = readLogsAction(positionals[0]);
  if (action === 'read') {
    return {
      ...commonInputFromFlags(flags),
      action,
      limit: positionals[1]?.trim() ? optionalCliNumber(positionals[1]) : undefined,
      cursor: positionals[2],
    };
  }
  return {
    ...commonInputFromFlags(flags),
    action,
    message: positionals.slice(1).join(' ') || undefined,
    restart: flags.restart,
  };
};

export const eventsCliReader: CliReader = (positionals, flags) => ({
  ...commonInputFromFlags(flags),
  limit: positionals[0]?.trim() ? optionalCliNumber(positionals[0]) : undefined,
  cursor: positionals[1],
});

export const networkCliReader: CliReader = (positionals, flags) => ({
  ...commonInputFromFlags(flags),
  action: readNetworkAction(positionals[0]),
  limit: optionalCliNumber(positionals[1]),
  include: flags.networkInclude ?? readNetworkInclude(positionals[2]),
});

export const audioCliReader: CliReader = (positionals, flags) => ({
  ...commonInputFromFlags(flags),
  action: readAudioAction(positionals[0]),
  probeAction: readAudioProbeAction(positionals[1]),
  durationMs: readAudioDurationMs(positionals[2]),
  bucketMs: optionalCliNumber(positionals[3]),
});

export const logsDaemonWriter: DaemonWriter = direct(LOGS_COMMAND_NAME, (input) =>
  logsPositionals(input as LogsOptions),
);

export const eventsDaemonWriter: DaemonWriter = (input) =>
  request(EVENTS_COMMAND_NAME, pagePositionals(input as EventsOptions), input);

export const networkDaemonWriter: DaemonWriter = (input) =>
  request(NETWORK_COMMAND_NAME, networkPositionals(input as NetworkOptions), {
    ...input,
    networkInclude: input.include,
  });

export const audioDaemonWriter: DaemonWriter = (input) =>
  request(AUDIO_COMMAND_NAME, audioPositionals(input as AudioOptions), input);

export const logsCommandFacet = defineCommandFacet({
  name: LOGS_COMMAND_NAME,
  effect: 'destructive',
  text: {
    summary: 'Manage session app logs',
    searchHint: 'console output device',
  },
  metadata: logsCommandMetadata,
  run: (client, input) => client.observability.logs(input),
  cliSchema: logsCliSchema,
  cliReader: logsCliReader,
  daemonWriter: logsDaemonWriter,
});

export const eventsCommandFacet = defineCommandFacet({
  name: EVENTS_COMMAND_NAME,
  effect: 'read',
  text: {
    summary: 'Read session event timeline',
    searchHint: 'history log',
  },
  metadata: eventsCommandMetadata,
  run: (client, input) => client.observability.events(input),
  cliSchema: eventsCliSchema,
  cliReader: eventsCliReader,
  daemonWriter: eventsDaemonWriter,
});

export const networkCommandFacet = defineCommandFacet({
  name: NETWORK_COMMAND_NAME,
  effect: 'write',
  text: {
    summary: 'Inspect HTTP(S) traffic from session logs',
    searchHint: 'requests api calls',
  },
  metadata: networkCommandMetadata,
  run: (client, input) => client.observability.network(input),
  cliSchema: networkCliSchema,
  cliReader: networkCliReader,
  daemonWriter: networkDaemonWriter,
});

export const audioCommandFacet = defineCommandFacet({
  name: AUDIO_COMMAND_NAME,
  effect: 'write',
  text: {
    summary: 'Probe audio levels',
    searchHint: 'sound volume level',
  },
  metadata: audioCommandMetadata,
  run: (client, input) => client.observability.audio(input),
  cliSchema: audioCliSchema,
  cliReader: audioCliReader,
  daemonWriter: audioDaemonWriter,
});

export const observabilityCommandFamily = defineCommandFamilyFromFacets({
  name: 'observability',
  commands: [logsCommandFacet, eventsCommandFacet, networkCommandFacet, audioCommandFacet],
});

function logsPositionals(input: LogsOptions): string[] {
  if (input.action === 'read') return [input.action, ...pagePositionals(input)];
  return [input.action ?? 'path', ...optionalString(input.message)];
}

function pagePositionals(input: { limit?: number; cursor?: string }): string[] {
  if (input.cursor === undefined) return optionalNumber(input.limit);
  return [input.limit === undefined ? '' : String(input.limit), input.cursor];
}

function networkPositionals(input: NetworkOptions): string[] {
  return [...(input.action ? [input.action] : []), ...optionalNumber(input.limit)];
}

function audioPositionals(input: AudioOptions): string[] {
  return [
    input.action ?? 'probe',
    input.probeAction ?? 'status',
    ...optionalNumber(input.durationMs),
    ...optionalNumber(input.bucketMs),
  ];
}

function readLogsAction(value: string | undefined): LogAction | undefined {
  if (value === undefined) return undefined;
  return parseStringMember(LOG_ACTION_VALUES, value, {
    message: 'logs requires path, start, stop, doctor, mark, clear, or read',
  });
}

function readNetworkAction(value: string | undefined): 'dump' | 'log' | undefined {
  if (value === undefined) return undefined;
  if (value === 'dump' || value === 'log') return value;
  throw new AppError('INVALID_ARGS', 'network requires dump or log');
}

function readNetworkInclude(value: string | undefined): NetworkIncludeMode | undefined {
  if (value === undefined) return undefined;
  return parseStringMember(NETWORK_INCLUDE_MODES, value, {
    message: 'network include must be summary, headers, body, or all',
  });
}

function readAudioAction(value: string | undefined): 'probe' | undefined {
  if (value === undefined) return undefined;
  return parseStringMember(AUDIO_ACTION_VALUES, value, {
    message: 'audio requires probe',
  });
}

function readAudioProbeAction(value: string | undefined): 'start' | 'status' | 'stop' | undefined {
  if (value === undefined) return undefined;
  return parseStringMember(AUDIO_PROBE_ACTION_VALUES, value, {
    message: 'audio probe requires start, status, or stop',
  });
}

function readAudioDurationMs(value: string | undefined): number | undefined {
  const durationSeconds = optionalCliNumber(value);
  return durationSeconds === undefined ? undefined : Math.round(durationSeconds * 1000);
}
