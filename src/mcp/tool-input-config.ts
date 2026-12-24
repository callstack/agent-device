import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type { FlagKey } from '@agent-device/command-registry/flag-types';
import type { CliFlags } from '@agent-device/contracts/command';
import {
  getCommandSchema,
  isFlagSupportedForCommand,
  mergeDefinedFlags,
  resolveBindingSettings,
  resolveConfigDefaults,
  type BindingSettings,
  type CommandName,
  type DevicePin,
  type JsonSchema,
} from '@agent-device/command-surface';

/** Applies operator config to a tool call without admitting policy settings from tool input. */
export function resolveMcpConfigDefaults(
  name: CommandName,
  explicitInput: Record<string, unknown>,
  supportedProperties: Readonly<Record<string, JsonSchema>>,
  host: HostEnvironment,
): { input: Record<string, unknown>; binding: BindingSettings; devicePin: DevicePin | undefined } {
  const configDefaults = resolveConfigDefaults({
    command: name,
    cwd: host.cwd,
    env: host.env,
    cliFlags: explicitInput as CliFlags,
  });
  const defaults = configDefaults.flags;
  const devicePin = configDefaults.devicePin;
  // Same rule as the CLI parser: an explicit-only flag comes from the call itself, never a default.
  const explicitOnly: readonly FlagKey[] = getCommandSchema(name)?.explicitOnlyFlags ?? [];
  const applicableDefaults: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(defaults)) {
    if (
      Object.hasOwn(supportedProperties, key) &&
      isFlagSupportedForCommand(key as FlagKey, name) &&
      !explicitOnly.includes(key as FlagKey)
    ) {
      applicableDefaults[key] = value;
    }
  }
  // A config default must never change a gesture kind it was not requested for: only gesture tap
  // reads holdMs as a config default. Pan reads it only from the tool call's own field, and every
  // other kind refuses the field, so a press-oriented config holdMs must not reach any of them.
  if (name === 'gesture' && explicitInput.kind !== 'tap') {
    delete applicableDefaults.holdMs;
  }
  return {
    input: mergeDefinedFlags(applicableDefaults, explicitInput),
    binding: resolveBindingSettings({
      env: host.env,
      policyOverrides: { sessionLock: defaults.sessionLock },
      configuredPlatform: defaults.platform,
      configuredSession: defaults.session,
    }),
    devicePin,
  };
}
