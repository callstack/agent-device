/**
 * Root client session: create a client, open an app (which returns its first
 * interactive snapshot), tap a node, then close the session — with typed error handling via the
 * exported error helpers.
 *
 * Demonstrates: `ensureDaemon`, `createAgentDeviceClient`, `AppError`, `isAgentDeviceError`,
 * and `normalizeAgentDeviceError` from the `agent-device` root export.
 *
 * Prerequisites: an `agent-device` daemon target (a booted iOS simulator).
 * This file typechecks without one; running it for real also requires
 * `pnpm build` first, so the package resolves at runtime.
 *
 * Run: node --experimental-strip-types examples/sdk/client-session.ts
 */
import {
  AppError,
  createAgentDeviceClient,
  ensureDaemon,
  isAgentDeviceError,
  normalizeAgentDeviceError,
} from 'agent-device';
import type { AgentDeviceClient } from 'agent-device';

async function resolveSnapshotCapableIosDevice(
  client: AgentDeviceClient,
): Promise<Awaited<ReturnType<AgentDeviceClient['devices']['list']>>[number]> {
  const devices = await client.devices.list({ platform: 'ios' });
  const device = devices[0];
  if (!device) {
    throw new AppError('DEVICE_NOT_FOUND', 'No iOS device available');
  }

  const capabilities = await client.devices.capabilities({ platform: 'ios' });
  if (!capabilities.availableCommands.includes('snapshot')) {
    throw new AppError('UNSUPPORTED_OPERATION', 'Selected target does not support snapshots');
  }

  return device;
}

function reportAgentDeviceError(error: unknown): void {
  const normalized = normalizeAgentDeviceError(error);
  console.error(`agent-device error [${normalized.code}]: ${normalized.message}`);
  if (normalized.hint) {
    console.error(`hint: ${normalized.hint}`);
  }
  process.exitCode = 1;
}

async function main(): Promise<void> {
  try {
    await ensureDaemon();
  } catch (error) {
    if (!isAgentDeviceError(error)) throw error;
    reportAgentDeviceError(error);
    return;
  }
  const client = createAgentDeviceClient({
    session: 'sdk-example',
    lockPolicy: 'reject',
    lockPlatform: 'ios',
  });

  try {
    const device = await resolveSnapshotCapableIosDevice(client);

    // An open with an app returns its first interactive snapshot, so no separate capture is needed.
    const opened = await client.apps.open({
      app: 'com.apple.Preferences',
      platform: 'ios',
      udid: device.id,
    });
    // A failed composed capture keeps the session open; capture again in that case.
    const nodes: ReadonlyArray<{ role?: string; ref?: string }> = opened.initialSnapshotError
      ? (await client.capture.snapshot({ interactiveOnly: true })).nodes
      : ((opened.snapshot?.nodes ?? []) as Array<{ role?: string; ref?: string }>);
    const target = nodes.find((node) => node.role === 'button');
    // A node carries a ref only when something can address it, and press needs that address.
    if (target?.ref !== undefined) {
      await client.interactions.press({ ref: target.ref });
    }
  } catch (error) {
    if (!isAgentDeviceError(error)) throw error;
    reportAgentDeviceError(error);
  } finally {
    try {
      await client.sessions.close();
    } catch (error) {
      if (!isAgentDeviceError(error) || error.code !== 'SESSION_NOT_FOUND') {
        reportAgentDeviceError(error);
      }
    }
  }
}

await main();
