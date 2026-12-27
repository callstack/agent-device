import type { HostEnvironment } from '@agent-device/kernel/source-value';
import { createBatchDaemonWriter } from './batch/projection.ts';
import type {
  AnyDaemonWriter,
  CommandInput,
  DaemonCommandRequest,
  DaemonWriterDependencies,
} from './cli-grammar/types.ts';
import { findCommandMetadata } from './command-metadata.ts';
import { refuseRetiredCommonInput } from './common-input-fields.ts';
import { readMetadataCommandFlags } from './command-flags.ts';
import { listCommandFamilyDaemonWriters } from './family/registry.ts';
import { AppError } from '@agent-device/kernel/errors';
import { refuseRetiredInput } from './input-audience.ts';
import { readInputFromCli } from './cli-grammar/registry.ts';
import { testCommandMetadata } from './replay/index.ts';
import { withCommandRuntimeHints } from './runtime-hints.ts';
import type { ReplayTestOptions } from '@agent-device/contracts/client';
import { readOptionalInteger, type CliFlags } from '@agent-device/contracts/command';

export type { AgentDeviceClient } from './client-port.ts';
export type { CommandMetadata, JsonSchema } from './command-contract.ts';
export { commandInputExample } from './command-contract.ts';
export type { InputAudience, InputAudienceMap } from './input-audience.ts';
export type { CommandName } from './command-metadata.ts';
export type { CommandExecutionResult } from './command-surface.ts';
export { COMMAND_OUTPUT_SCHEMAS } from './command-output-schemas.ts';
export { COMMON_INPUT_AUDIENCE } from './common-input-fields.ts';
export { aliasInputRefusal, operatorAudience, operatorInputRefusal } from './input-audience.ts';
export { buildRequestFlags } from './command-flags.ts';
export { runCommand } from './command-surface.ts';
export { readInputFromCli };
export { readCliBatchStepsJson } from './batch/batch-steps.ts';
export { readMetroPrepareKind } from './metro/prepare-kind.ts';
export {
  findCommandMetadata,
  isCommandName,
  listCommandMetadata,
  listMcpCommandMetadata,
} from './command-metadata.ts';
export { commandFamilyName } from './family/registry.ts';
export {
  assertCommandPositionalArity,
  getCliCommandSchema,
  getCommandSchema,
} from './schema/command-schema.ts';
export { isFlagSupportedForCommand } from './schema/option-schema.ts';
export {
  applyDefaultPlatformBinding,
  resolveBindingSettings,
  resolveConfigDefaults,
  type BindingSettings,
} from './schema/cli-config.ts';
export { mergeDefinedFlags } from './schema/merge-flags.ts';

export function readReplayTestOptionsFromCli(
  positionals: string[],
  flags: CliFlags,
): ReplayTestOptions {
  const input = readInputFromCli('test', positionals, flags);
  return withCommandRuntimeHints(testCommandMetadata.readInput(input));
}

const daemonWriters = {
  ...listCommandFamilyDaemonWriters(),
  batch: createBatchDaemonWriter(prepareBatchDaemonCommandRequest),
} satisfies Record<string, AnyDaemonWriter>;

export type DaemonCommandName = keyof typeof daemonWriters;

async function prepareBatchDaemonCommandRequest(
  command: string,
  input: CommandInput,
  stepNumber: number,
  host: HostEnvironment,
  coordinateUnit: CommandInput['coordinateUnit'],
  deps?: DaemonWriterDependencies,
): Promise<DaemonCommandRequest> {
  const writer = (daemonWriters as Readonly<Record<string, AnyDaemonWriter>>)[command];
  if (!writer) {
    throw new Error(`Missing daemon writer for batch command: ${command}`);
  }
  const metadata = findCommandMetadata(command);
  if (!metadata) {
    throw new Error(`Missing command metadata for batch command: ${command}`);
  }
  try {
    const stepInput = metadata.readInput(input) as CommandInput;
    // Only a dp batch lets a pixel amount carry a fraction; a native one refuses it here, before
    // any step reaches the daemon, as it always did.
    if (coordinateUnit !== 'dp') assertWholePixelAmounts(stepInput as Record<string, unknown>);
    return await prepareRequestWithMetadataFlags(
      writer,
      metadata,
      coordinateUnit === undefined ? stepInput : { ...stepInput, coordinateUnit },
      host,
      deps,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new AppError(
      'INVALID_ARGS',
      `Batch step ${stepNumber} ${command} input is invalid: ${message}`,
      undefined,
      error,
    );
  }
}

function assertWholePixelAmounts(input: Record<string, unknown>): void {
  for (const key of ['jitterPx', 'pixels', 'distance']) readOptionalInteger(input, key, { min: 0 });
}

/** Projects client options; `AgentDeviceClient` owns each command's option contract. */
export async function prepareDaemonCommandRequest(
  command: DaemonCommandName,
  input: CommandInput,
  host: HostEnvironment,
  deps?: DaemonWriterDependencies,
): Promise<DaemonCommandRequest> {
  const writer = daemonWriters[command];
  if (!writer) {
    throw new Error(`Missing daemon writer for command: ${command}`);
  }
  refuseRetiredCommonInput(input as Record<string, unknown>);
  const metadata = findCommandMetadata(command);
  const deviceNeeds = metadata?.inputAudience?.deviceNeeds;
  if (deviceNeeds?.kind === 'retired') {
    refuseRetiredInput(input as Record<string, unknown>, 'deviceNeeds', deviceNeeds.message);
  }
  return await prepareRequestWithMetadataFlags(writer, metadata, input, host, deps);
}

async function prepareRequestWithMetadataFlags(
  writer: AnyDaemonWriter,
  metadata: ReturnType<typeof findCommandMetadata>,
  input: CommandInput,
  host: HostEnvironment,
  deps?: DaemonWriterDependencies,
): Promise<DaemonCommandRequest> {
  const request = await writer(input, host, deps);
  return {
    ...request,
    ...(metadata ? { metadataFlags: readMetadataCommandFlags(metadata, request.options) } : {}),
  };
}

export type { DevicePin } from '@agent-device/contracts/device';
