import { PUBLIC_COMMANDS } from '@agent-device/command-registry/catalog';
import type { CommandSchemaOverride } from '@agent-device/command-registry/command-schema';
import type { CommandResultMap } from '@agent-device/command-registry/command-result';
import { DEVICE_TARGETS } from '@agent-device/kernel/device';
import {
  booleanField,
  enumSchema,
  looseObjectSchema,
  numberSchema,
  objectSchema,
  stringField,
  stringSchema,
} from '../command-input.ts';
import { commonInputFromFlags, direct } from '../cli-grammar/common.ts';
import type { CliReader, DaemonWriter } from '../cli-grammar/types.ts';
import type { JsonSchema } from '../command-contract.ts';
import { defineCommandFacet } from '../family/types.ts';
import { defineFieldCommandMetadata } from '../field-command-contract.ts';

/**
 * This family's advertised MCP `outputSchema`, keyed by daemon command name and projected into
 * the command map by `command-output-schemas.ts`.
 */
export const DOCTOR_COMMAND_OUTPUT_SCHEMAS = {
  // packages/contracts/src/doctor.ts
  doctor: objectSchema(
    {
      status: enumSchema(['pass', 'warn', 'fail', 'info']),
      summary: stringSchema(),
      kind: enumSchema(['auto', 'react-native', 'expo', 'repack']),
      platform: stringSchema(),
      target: enumSchema(DEVICE_TARGETS),
      targetApp: stringSchema(),
      metro: objectSchema({ host: stringSchema(), port: numberSchema() }, ['host', 'port']),
      checks: {
        type: 'array',
        items: objectSchema(
          {
            id: stringSchema(),
            status: enumSchema(['pass', 'warn', 'fail', 'info']),
            summary: stringSchema(),
            hint: stringSchema(),
            command: stringSchema(),
            evidence: looseObjectSchema(),
          },
          ['id', 'status', 'summary'],
        ),
      },
    },
    ['status', 'summary', 'kind', 'checks'],
  ),
} satisfies Pick<Record<keyof CommandResultMap, JsonSchema>, 'doctor'>;

const doctorCommandMetadata = defineFieldCommandMetadata(
  'doctor',
  'Diagnose device, app, development-server, and React Native or Expo readiness issues. Returns compact evidence for local inventory, sessions, optional app discovery, toolchains, and server reachability.',
  {
    targetApp: stringField(
      'Installed app package/bundle id or app name to verify without opening a session.',
    ),
    remote: booleanField('Check remote connection setup instead of local device inventory.'),
    probeCopy: booleanField(
      'Run a bounded read-only CoreDevice files-domain readiness probe on physical iOS devices.',
    ),
  },
);

const doctorCliSchema = {
  usageOverride: 'doctor [--platform ios|android|harmonyos|vega|macos|linux|web|apple]',
  allowedFlags: ['targetApp', 'remote', 'probeCopy'],
} as const satisfies CommandSchemaOverride;

const doctorCliReader: CliReader = (_positionals, flags) => ({
  ...commonInputFromFlags(flags),
  targetApp: flags.targetApp,
  remote: flags.remote,
  probeCopy: flags.probeCopy,
});

const doctorDaemonWriter: DaemonWriter = direct(PUBLIC_COMMANDS.doctor);

export const doctorCommandFacet = defineCommandFacet({
  name: 'doctor',
  effect: 'write',
  text: {
    summary: 'Diagnose device, app, dev-server, and RN/Expo readiness',
    searchHint: 'health check setup troubleshoot',
    cliDetail:
      'Run doctor locally on the Metro host from your project directory. For local Metro on Android ADB or Limrun iOS, open <app> --metro-port 8085 verifies the project and forwards that port. Doctor checks reachability without creating a route. Doctor decides whether to check Metro reachability from the project or runtime settings. The daemon skips Metro checks for requests through the proxy and for all HTTP requests to a daemon with an auth hook. On iOS simulators doctor also warms the XCTest runner build cache in the background when missing. On physical iOS devices doctor reports CoreDevice transport, tunnel, and lock state; pass --probe-copy to run a bounded read-only CoreDevice files-domain readiness probe. Pass --app to verify a target app on the one matching booted device without opening a session. Use --remote to check remote connection setup without probing local devices. Doctor answers by its request deadline. A platform whose device inventory has not answered by then gets a device-<platform> check with evidence.reason doctor_inventory_deadline_exceeded. Default output is compact. Use --json for full checks and evidence.',
    mcpDetail:
      'For Metro reachability, run doctor locally on the Metro host from your project directory. On iOS simulators doctor also warms the XCTest runner build cache in the background when missing.',
  },
  metadata: doctorCommandMetadata,
  run: (client, input) => client.command.doctor(input),
  cliSchema: doctorCliSchema,
  cliReader: doctorCliReader,
  daemonWriter: doctorDaemonWriter,
});
