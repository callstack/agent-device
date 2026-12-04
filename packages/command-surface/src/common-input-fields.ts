import type { CliFlags } from '@agent-device/contracts/command';
import type {
  AgentDeviceRequestOverrides,
  AgentDeviceSelectionOptions,
} from '@agent-device/contracts/client';
import {
  DEVICE_TARGETS,
  PLATFORM_SELECTORS,
  type DeviceTarget,
  type PlatformSelector,
} from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import type { JsonSchema } from './command-contract.ts';
import {
  operatorAudience,
  refuseRetiredInput,
  type InputAudience,
  type InputAudienceMap,
} from './input-audience.ts';
import { compactRecord, optionalBoolean, optionalEnum, optionalString } from './input-readers.ts';

export type CommonCommandInput = Pick<
  AgentDeviceRequestOverrides,
  'session' | 'daemonBaseUrl' | 'daemonAuthToken' | 'tenant' | 'runId' | 'leaseId' | 'cwd' | 'debug'
> & {
  platform?: PlatformSelector;
  deviceTarget?: DeviceTarget;
  device?: string;
  udid?: string;
  serial?: string;
  iosSimulatorDeviceSet?: string;
  iosXctestrunFile?: string;
  iosXctestDerivedDataPath?: string;
  iosXctestEnvDir?: string;
  androidDeviceAllowlist?: string;
  /** `--no-record`: common to every recordable command (see `commonInputFromFlags`). */
  noRecord?: boolean;
};

export type CommonInputReadOptions = {
  readTargetAlias?: boolean;
};

/**
 * `cli-grammar/common.ts`'s two flag-derived projections a row can join:
 * `input` is the reader-input shape (`commonInputFromFlags`, compacted), `selection` is the
 * client-options shape kept by `is`/`find`/`wait`/`settings` (`selectionOptionsFromFlags`,
 * not compacted). A row absent from both is never read off `CliFlags` at all.
 */
export type CommonFlagProjection = 'input' | 'selection';

/**
 * One row per input key every command accepts. The JSON schema, the readers,
 * the client-options projection, the model-facing audience boundary, and the two
 * flag-derived projections below are all derived from this table, so adding or
 * reclassifying a common key is a one-row edit rather than a matching edit across
 * parallel enumerations.
 */
type CommonInputFieldSpec = {
  /** Advertised property. Absent for a key each command schema carries itself (`noRecord`). */
  schema?: JsonSchema;
  /** Absent for a schema-only alias, whose value another row's reader picks up. */
  read?: (record: Record<string, unknown>, options: CommonInputReadOptions) => unknown;
  /** Client-options key, when the projection renames it. */
  clientKey?: string;
  /** Who may write the key. Absent means the model — see `input-audience.ts`. */
  audience?: InputAudience;
} & (
  | {
      /** Which of `cli-grammar/common.ts`'s flag-derived projections include this row. */
      flagIn: readonly CommonFlagProjection[];
      /**
       * The `CliFlags` property this key reads, when its spelling differs (e.g. `deviceTarget`
       * reads `flags.target`) or matches outright. Required together with `flagIn` and typed
       * against `CliFlags`, so a row can only join a projection by naming a flag that actually
       * exists — `cwd` and `debug`, which have no `CliFlags` counterpart, cannot declare
       * `flagIn` at all rather than compiling to a binding that reads `undefined` forever.
       */
      flagKey: keyof CliFlags;
    }
  | { flagIn?: undefined; flagKey?: undefined }
);

/**
 * The common operator shape: the value comes from the key's own environment
 * variable or its `~/.agent-device/config.json` entry. It covers every kind of
 * operator-owned common key — the credential and the endpoint it is sent to
 * (a model-writable `daemonBaseUrl` would redirect the env-resolved
 * `daemonAuthToken` to an arbitrary server), the build and device-set paths,
 * which select operator infrastructure rather than per-call work, and the
 * tenant, run, lease, and device-allowlist scope the connection is admitted under.
 */
const ENV_OR_OPERATOR_CONFIG = operatorAudience({ operatorConfig: true });

const RETIRED_READINESS_TIMEOUT_MESSAGE =
  'readinessTimeoutMs was removed; add an explicit wait for the target before the interaction.';

const COMMON_INPUT_FIELDS = {
  session: {
    schema: { type: 'string', description: 'Session name.' },
    read: (record) => optionalString(record, 'session'),
    flagKey: 'session',
    flagIn: ['input'],
  },
  platform: {
    schema: {
      type: 'string',
      enum: PLATFORM_SELECTORS,
      description: 'Device platform.',
    },
    read: (record) => optionalEnum(record, 'platform', PLATFORM_SELECTORS),
    flagKey: 'platform',
    flagIn: ['input', 'selection'],
  },
  deviceTarget: {
    schema: {
      type: 'string',
      enum: DEVICE_TARGETS,
      description: 'Device form factor.',
    },
    read: readDeviceTarget,
    clientKey: 'target',
    flagKey: 'target',
    flagIn: ['input', 'selection'],
  },
  target: {
    // Read through `deviceTarget` above, which reconciles the two spellings.
    schema: {
      type: 'string',
      enum: DEVICE_TARGETS,
      description: 'Alias for deviceTarget.',
    },
    audience: { kind: 'alias', of: 'deviceTarget' },
  },
  device: {
    schema: {
      type: 'string',
      description: 'Device name; ids go in udid or serial.',
    },
    read: (record) => optionalString(record, 'device'),
    flagKey: 'device',
    flagIn: ['input', 'selection'],
  },
  udid: {
    schema: {
      type: 'string',
      description: 'Apple device or simulator UDID.',
    },
    read: (record) => optionalString(record, 'udid'),
    flagKey: 'udid',
    flagIn: ['input', 'selection'],
  },
  serial: {
    schema: {
      type: 'string',
      description: 'Android, HarmonyOS, or Vega VVD serial.',
    },
    read: (record) => optionalString(record, 'serial'),
    flagKey: 'serial',
    flagIn: ['input', 'selection'],
  },
  iosSimulatorDeviceSet: {
    schema: {
      type: 'string',
      description: 'iOS simulator device-set path used for device resolution.',
    },
    read: (record) => optionalString(record, 'iosSimulatorDeviceSet'),
    audience: operatorAudience({ envFlagKeys: [], operatorConfig: true }),
    flagKey: 'iosSimulatorDeviceSet',
    flagIn: ['input', 'selection'],
  },
  iosXctestrunFile: {
    schema: {
      type: 'string',
      description:
        'Externally built iOS XCTest runner .xctestrun artifact path. Build it with the same agent-device version.',
    },
    read: (record) => optionalString(record, 'iosXctestrunFile'),
    audience: ENV_OR_OPERATOR_CONFIG,
    flagKey: 'iosXctestrunFile',
    flagIn: ['input'],
  },
  iosXctestDerivedDataPath: {
    schema: {
      type: 'string',
      description: 'Derived data path for external iOS XCTest runner execution.',
    },
    read: (record) => optionalString(record, 'iosXctestDerivedDataPath'),
    audience: ENV_OR_OPERATOR_CONFIG,
    flagKey: 'iosXctestDerivedDataPath',
    flagIn: ['input'],
  },
  iosXctestEnvDir: {
    schema: {
      type: 'string',
      description: 'Writable directory for iOS XCTest runner env overlays.',
    },
    read: (record) => optionalString(record, 'iosXctestEnvDir'),
    audience: ENV_OR_OPERATOR_CONFIG,
    flagKey: 'iosXctestEnvDir',
    flagIn: ['input'],
  },
  androidDeviceAllowlist: {
    schema: {
      type: 'string',
      description: 'Android serial allowlist used for device resolution.',
    },
    read: (record) => optionalString(record, 'androidDeviceAllowlist'),
    audience: ENV_OR_OPERATOR_CONFIG,
    flagKey: 'androidDeviceAllowlist',
    flagIn: ['input', 'selection'],
  },
  noRecord: {
    // `readFieldInput` keeps ONLY declared metadata fields plus this common
    // input, so a flag absent here is filtered out of every field-based
    // command's input before the client ever sees it. `flagIn` below is the
    // seam that used to be hand-maintained (#1304/#1305, #1311, #1313); it now
    // rides both flag-derived projections from one row instead of two literals
    // to keep in sync. That row still has to say so itself — a new common key
    // that omits `flagIn` still joins neither projection silently, the same
    // failure mode as before, just now a one-line omission instead of a
    // missing entry in two hand-written lists.
    read: (record) => optionalBoolean(record, 'noRecord'),
    flagKey: 'noRecord',
    flagIn: ['input', 'selection'],
  },
  readinessTimeoutMs: {
    audience: { kind: 'retired', message: RETIRED_READINESS_TIMEOUT_MESSAGE },
    read: (record) =>
      refuseRetiredInput(record, 'readinessTimeoutMs', RETIRED_READINESS_TIMEOUT_MESSAGE),
  },
  daemonBaseUrl: {
    schema: { type: 'string', description: 'Remote daemon base URL.' },
    read: (record) => optionalString(record, 'daemonBaseUrl'),
    audience: ENV_OR_OPERATOR_CONFIG,
  },
  daemonAuthToken: {
    schema: { type: 'string', description: 'Remote daemon auth token.' },
    read: (record) => optionalString(record, 'daemonAuthToken'),
    audience: ENV_OR_OPERATOR_CONFIG,
  },
  tenant: {
    schema: { type: 'string', description: 'Remote tenant identifier.' },
    read: (record) => optionalString(record, 'tenant'),
    audience: ENV_OR_OPERATOR_CONFIG,
  },
  runId: {
    schema: { type: 'string', description: 'Lease run identifier.' },
    read: (record) => optionalString(record, 'runId'),
    audience: ENV_OR_OPERATOR_CONFIG,
  },
  leaseId: {
    schema: { type: 'string', description: 'Existing lease identifier.' },
    read: (record) => optionalString(record, 'leaseId'),
    audience: ENV_OR_OPERATOR_CONFIG,
  },
  cwd: {
    schema: { type: 'string', description: 'Working directory for command execution.' },
    read: (record) => optionalString(record, 'cwd'),
    audience: operatorAudience({
      operatorPath:
        'Start the process serving these tools in the desired working directory, or pass absolute paths.',
    }),
  },
  debug: {
    schema: { type: 'boolean', description: 'Enable debug diagnostics.' },
    read: (record) => optionalBoolean(record, 'debug'),
    // Diagnostics for whoever debugs agent-device, not per-call work for a model.
    audience: operatorAudience({
      operatorPath: 'Run the same command from a terminal with --debug to see diagnostics.',
    }),
  },
} as const satisfies Record<
  keyof CommonCommandInput | 'target' | 'readinessTimeoutMs',
  CommonInputFieldSpec
>;

const COMMON_INPUT_ROWS: ReadonlyArray<readonly [string, CommonInputFieldSpec]> =
  Object.entries(COMMON_INPUT_FIELDS);

/**
 * Every common key a command's structured input recognizes, including the
 * alias (`target`) and the retired key whose own reader answers with migration
 * guidance. Batch step admission composes this with a command's own field keys
 * (`commandInputKeys`), so an unknown-key refusal can never name a key the
 * nested reader would have accepted.
 */
export const COMMON_INPUT_KEYS: readonly string[] = COMMON_INPUT_ROWS.map(([key]) => key);

/** Common keys no model-facing tool schema advertises. */
export const COMMON_INPUT_AUDIENCE: InputAudienceMap = Object.fromEntries(
  COMMON_INPUT_ROWS.flatMap(([key, field]) => (field.audience ? [[key, field.audience]] : [])),
);

/**
 * Refuses every retired common key. `readFieldInput` reaches the same rows; this covers the Node
 * client, which hands its options to the daemon writers without reading them through fields.
 */
export function refuseRetiredCommonInput(record: Record<string, unknown>): void {
  for (const [key, audience] of Object.entries(COMMON_INPUT_AUDIENCE)) {
    if (audience.kind === 'retired') refuseRetiredInput(record, key, audience.message);
  }
}

export function commonProperties(): Record<string, JsonSchema> {
  return Object.fromEntries(
    COMMON_INPUT_ROWS.flatMap(([key, field]) => (field.schema ? [[key, field.schema]] : [])),
  );
}

export function readCommonInput(
  record: Record<string, unknown>,
  options: CommonInputReadOptions = {},
): CommonCommandInput {
  const input: Record<string, unknown> = {};
  for (const [key, field] of COMMON_INPUT_ROWS) {
    if (!field.read) continue;
    const value = field.read(record, options);
    if (value !== undefined) input[key] = value;
  }
  return input as CommonCommandInput;
}

export function commonToClientOptions(
  input: CommonCommandInput,
): AgentDeviceRequestOverrides & AgentDeviceSelectionOptions {
  const options: Record<string, unknown> = {};
  for (const [key, field] of COMMON_INPUT_ROWS) {
    if (!field.read) continue;
    // Every `to*Options` projection (`toPressOptions`, `toGetOptions`, ...)
    // rebuilds the client options object from this helper plus its own named
    // fields, so a key absent from the table is dropped here even when the
    // reader forwarded it and `readCommonInput` kept it (#1304/#1305).
    options[field.clientKey ?? key] = input[key as keyof CommonCommandInput];
  }
  return compactRecord(options) as AgentDeviceRequestOverrides & AgentDeviceSelectionOptions;
}

/**
 * `cli-grammar/common.ts`'s two `CliFlags` readers (`commonInputFromFlags`,
 * `selectionOptionsFromFlags`) project this same table instead of restating
 * their key lists: a row joins a projection only when `flagIn` names it, and
 * its output key is the row key for `input`, or `clientKey ?? key` for
 * `selection` — the same renaming `commonToClientOptions` already applies.
 */
export function commonFlagProjection(
  flags: CliFlags,
  projection: CommonFlagProjection,
): Record<string, unknown> {
  const options: Record<string, unknown> = {};
  for (const [key, field] of COMMON_INPUT_ROWS) {
    if (field.flagIn === undefined || !field.flagIn.includes(projection)) continue;
    const outputKey = projection === 'selection' ? (field.clientKey ?? key) : key;
    options[outputKey] = flags[field.flagKey];
  }
  return options;
}

function readDeviceTarget(
  record: Record<string, unknown>,
  options: CommonInputReadOptions,
): DeviceTarget | undefined {
  const deviceTarget = optionalEnum(record, 'deviceTarget', DEVICE_TARGETS);
  if (options.readTargetAlias === false || record.target === undefined) return deviceTarget;
  const targetAlias = optionalEnum(record, 'target', DEVICE_TARGETS);
  if (deviceTarget !== undefined && targetAlias !== deviceTarget) {
    throw new AppError(
      'INVALID_ARGS',
      'Expected target alias to match deviceTarget when both are set.',
    );
  }
  return deviceTarget ?? targetAlias;
}
