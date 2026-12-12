import { startInProcessAgentDevice } from 'agent-device';

const host = await startInProcessAgentDevice({ stateDir: './.agent-device/worker-1' });
try {
  const client = host.createClient({ session: 'checkout' });
  const devices = await client.devices.list({ platform: 'ios' });
  console.log(devices);
} finally {
  const report = await host.close();
  if (
    report.requests.abandoned ||
    report.sessions.failed ||
    report.leaseCleanupFailures?.length ||
    report.providerReleases.pending.length ||
    report.providerReleases.unknown.length ||
    report.platformOwners !== 'closed' ||
    report.plugins.failed.length ||
    report.plugins.pending.length
  ) {
    console.error('Incomplete device cleanup', report);
    process.exitCode = 1;
  }
}
