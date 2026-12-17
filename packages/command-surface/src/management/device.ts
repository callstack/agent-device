import { PUBLIC_COMMANDS } from '@agent-device/command-registry/catalog';
import type { CommandSchemaOverride } from '@agent-device/command-registry/command-schema';
import type { CommandResultMap } from '@agent-device/command-registry/command-result';
import {
  BOOT_PICK_POLICIES,
  DEVICE_KINDS,
  DEVICE_TARGETS,
  PUBLIC_PLATFORMS,
} from '@agent-device/kernel/device';
import {
  booleanField,
  booleanSchema,
  integerField,
  enumField,
  enumSchema,
  looseObjectSchema,
  numberSchema,
  objectSchema,
  stringSchema,
} from '../command-input.ts';
import type { JsonSchema } from '../command-contract.ts';
import { commonInputFromFlags, direct } from '../cli-grammar/common.ts';
import type { CliReader, DaemonWriter } from '../cli-grammar/types.ts';
import { defineCommandFacet } from '../family/types.ts';
import { defineFieldCommandMetadata } from '../field-command-contract.ts';

// boot / shutdown share the resolved-device header (packages/contracts/src/device.ts).
const deviceHeaderProperties: Record<string, JsonSchema> = {
  // Public leaf vocabulary (ios | macos | android | harmonyos | vega | linux | web): boot/shutdown
  // emit publicPlatformString, never the internal `apple` platform.
  platform: enumSchema(PUBLIC_PLATFORMS),
  target: enumSchema(DEVICE_TARGETS),
  device: stringSchema('Human-readable device name.'),
  id: stringSchema('Stable device id.'),
  kind: enumSchema(DEVICE_KINDS),
};
const deviceHeaderRequired = ['platform', 'target', 'device', 'id', 'kind'] as const;

// TargetShutdownResult (packages/contracts/src/target-shutdown-contract.ts).
const targetShutdownResultSchema: JsonSchema = objectSchema(
  {
    success: booleanSchema(),
    exitCode: numberSchema(),
    stdout: stringSchema(),
    stderr: stringSchema(),
    error: looseObjectSchema('Normalized error detail when shutdown failed.'),
  },
  ['success', 'exitCode', 'stdout', 'stderr'],
);

/**
 * This family's advertised MCP `outputSchema`s, keyed by daemon command name and projected into
 * the command map by `command-output-schemas.ts`. Non-strict like every other entry: no
 * `additionalProperties: false`, so additive response fields such as `cost` keep validating.
 * Neither command carries the post-action observation trait (#1652): both are device-runtime
 * commands, not interaction commands, so no settle graft applies here.
 */
export const DEVICE_MANAGEMENT_COMMAND_OUTPUT_SCHEMAS = {
  boot: objectSchema(
    {
      ...deviceHeaderProperties,
      booted: { type: 'boolean', const: true },
      selection: objectSchema(
        {
          reason: stringSchema('Why this device was chosen, such as newest-bootable-local.'),
          source: stringSchema('Where it came from: session, local, or provider.'),
          candidateCount: numberSchema(),
          bootOccurred: booleanSchema(),
        },
        ['reason', 'source', 'candidateCount', 'bootOccurred'],
      ),
    },
    [...deviceHeaderRequired, 'booted'],
  ),
  shutdown: objectSchema({ ...deviceHeaderProperties, shutdown: targetShutdownResultSchema }, [
    ...deviceHeaderRequired,
    'shutdown',
  ]),
} satisfies Pick<Record<keyof CommandResultMap, JsonSchema>, 'boot' | 'shutdown'>;

const devicesCommandMetadata = defineFieldCommandMetadata(
  'devices',
  'List available devices and simulators that can be selected for automation. Results include the platform, device name, and available platform-specific identifiers for selection.',
  {},
);

const capabilitiesCommandMetadata = defineFieldCommandMetadata(
  'capabilities',
  'List the commands supported by the selected device or active session. Device-selection inputs support capability checks without an open session.',
  {},
);

const bootCommandMetadata = defineFieldCommandMetadata(
  'boot',
  'Boot or prepare the selected device or simulator so later commands can target it. The device is chosen through the device-selection inputs, not by naming it here. On Limrun, allocate or reuse an instance. Existing-instance credentials attach without creating one.',
  {
    headless: booleanField('Boot without showing simulator UI when supported.'),
    pick: enumField(
      BOOT_PICK_POLICIES,
      'When no device is named and several equally preferred devices match, all shut down, boot one instead of failing: newest picks mobile over TV, then the newest OS version, then the first name in name order (numbers compared by value; not device age), which alone decides for stopped Android AVDs because they report no OS version. Several booted matches still fail.',
    ),
    timeoutMs: integerField(
      'Startup budget in milliseconds. Bounds the boot wait, so a never-booted Simulator can finish its first-boot migration or a cold emulator its boot; omit for the default startup behavior.',
      { min: 1 },
    ),
  },
);

const shutdownCommandMetadata = defineFieldCommandMetadata(
  'shutdown',
  'Shutdown a selected simulator or emulator. On Limrun, delete a created instance or release an attachment. Apps and data on a deleted instance are lost. A Limrun connection without an instance fails with DEVICE_NOT_FOUND and details.reason provider_instance_unallocated and creates nothing.',
  {},
);

const bootCliSchema = {
  allowedFlags: ['headless', 'pick', 'timeoutMs'],
} as const satisfies CommandSchemaOverride;

const devicesCliSchema = {} as const satisfies CommandSchemaOverride;

const capabilitiesCliSchema = {} as const satisfies CommandSchemaOverride;

const shutdownCliSchema = {} as const satisfies CommandSchemaOverride;

const commonCliReader: CliReader = (_positionals, flags) => commonInputFromFlags(flags);

const bootCliReader: CliReader = (_positionals, flags) => ({
  ...commonInputFromFlags(flags),
  headless: flags.headless,
  pick: flags.pick,
  timeoutMs: flags.timeoutMs,
});

const devicesDaemonWriter: DaemonWriter = direct(PUBLIC_COMMANDS.devices);
const capabilitiesDaemonWriter: DaemonWriter = direct(PUBLIC_COMMANDS.capabilities);
const bootDaemonWriter: DaemonWriter = direct(PUBLIC_COMMANDS.boot);
const shutdownDaemonWriter: DaemonWriter = direct(PUBLIC_COMMANDS.shutdown);

const devicesCommandFacet = defineCommandFacet({
  name: 'devices',
  effect: 'read',
  text: {
    summary: 'List available devices and simulators',
    searchHint: 'emulators udid serial',
    // HarmonyOS is the optional family a terminal user is most likely to name here without it, so
    // the install command is answered where the list is asked for, not on the compact card.
    cliDetail:
      'An absent optional platform answers details.reason plugin-not-installed with its install command. Follow the command it prints. For Android emulators, devices.allow matches the ADB serial while running and the AVD name while stopped. Local apksim instances are listed with the --serial value that selects them; no command selects one without it.',
  },
  metadata: devicesCommandMetadata,
  run: (client, input) => client.devices.list(input),
  cliSchema: devicesCliSchema,
  cliReader: commonCliReader,
  daemonWriter: devicesDaemonWriter,
});

const capabilitiesCommandFacet = defineCommandFacet({
  name: 'capabilities',
  effect: 'read',
  text: {
    summary: 'List supported commands for the selected device',
    searchHint: 'features',
    cliDetail: 'Select an explicit target with --platform/--device/--udid/--serial.',
  },
  metadata: capabilitiesCommandMetadata,
  run: (client, input) => client.devices.capabilities(input),
  cliSchema: capabilitiesCliSchema,
  cliReader: commonCliReader,
  daemonWriter: capabilitiesDaemonWriter,
});

const bootCommandFacet = defineCommandFacet({
  name: 'boot',
  effect: 'write',
  text: {
    summary: 'Boot target device/simulator',
    searchHint: 'start emulator',
  },
  metadata: bootCommandMetadata,
  run: (client, input) => client.devices.boot(input),
  cliSchema: bootCliSchema,
  cliReader: bootCliReader,
  daemonWriter: bootDaemonWriter,
});

const shutdownCommandFacet = defineCommandFacet({
  name: 'shutdown',
  effect: 'destructive',
  text: {
    summary: 'Shutdown target simulator/emulator',
    searchHint: 'stop',
    cliDetail: 'For an active session, use close --shutdown.',
  },
  metadata: shutdownCommandMetadata,
  run: (client, input) => client.devices.shutdown(input),
  cliSchema: shutdownCliSchema,
  cliReader: commonCliReader,
  daemonWriter: shutdownDaemonWriter,
});

export const deviceManagementCommandFacets = [
  devicesCommandFacet,
  capabilitiesCommandFacet,
  bootCommandFacet,
  shutdownCommandFacet,
] as const;
