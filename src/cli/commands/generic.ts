import { runCliCommandWithOutput } from '../../commands/cli-runner.ts';
import {
  responseWarningRoute,
  routeResponseWarnings,
  type CliOutput,
} from '@agent-device/command-output';
import { findCommandMetadata } from '@agent-device/command-surface';
import type { CliFlags } from '@agent-device/contracts/command';
import { readCommandMessage } from '@agent-device/kernel/success-text';
import { isNonDefaultResponseLevel } from '@agent-device/kernel/contracts';
import { writeCommandOutput, writeCliOutput } from './shared.ts';
import type { ClientBackedCliCommandName } from './client-backed.ts';
import type { ClientCommandParams } from './router-types.ts';
import type { CommandRequestResult, LeaseDevice } from '@agent-device/contracts/client';
import { isRecord } from '@agent-device/kernel/record';

export async function runGenericClientBackedCommand({
  command,
  positionals,
  flags,
  client,
  host,
  commandProgress,
  leaseDevice,
}: ClientCommandParams & { command: ClientBackedCliCommandName }): Promise<boolean> {
  const { result, cliOutput: formatted } = await runCliCommandWithOutput({
    client,
    command,
    positionals,
    flags,
    commandProgress,
    env: host.env,
  });
  const cliOutput =
    command === 'open' && formatted && leaseDevice
      ? withLeaseDevice(formatted, leaseDevice)
      : formatted;
  // Default formatters can drop fields from leveled payloads such as snapshot digests.
  if (isNonDefaultResponseLevel(flags.responseLevel)) {
    const leveled =
      command === 'open' && leaseDevice && isRecord(result)
        ? { ...result, lease: { device: leaseDevice } }
        : result;
    await writeCommandOutput(flags, leveled, () => JSON.stringify(leveled, null, 2));
    return true;
  }
  if (cliOutput) {
    await writeCliOutput(flags, cliOutput);
  } else {
    await writeGenericCliOutput(command, flags, result);
  }
  return true;
}

async function writeGenericCliOutput(
  command: ClientBackedCliCommandName,
  flags: CliFlags,
  data: CommandRequestResult,
): Promise<void> {
  // A command with no formatter still owes the response's warnings: it renders through the same
  // router, on the stream its descriptor says its caller reads (#2682).
  await writeCliOutput(
    flags,
    routeResponseWarnings(
      { data, text: readCommandMessage(isRecord(data) ? data : undefined) },
      data,
      responseWarningRoute(findCommandMetadata(command)),
    ),
  );
}

/** Adds the device a proxy backend granted for the lease's device spec to the `open` output. */
function withLeaseDevice(output: CliOutput, device: LeaseDevice): CliOutput {
  const lease = { lease: { device } };
  const facts = [
    device.model,
    device.osVersion,
    device.imageTag,
    device.physical ? 'physical' : 'virtual',
  ].filter((fact): fact is string => Boolean(fact));
  const leasedLine = `Leased device: ${facts.join(', ')}`;
  return {
    ...output,
    data: isRecord(output.data) ? { ...output.data, ...lease } : output.data,
    ...(isRecord(output.jsonData) ? { jsonData: { ...output.jsonData, ...lease } } : {}),
    text: output.text ? `${output.text}\n${leasedLine}` : leasedLine,
  };
}
