import type { ReasonTable } from '@agent-device/kernel/errors';

export const JOB = {
  // Specify iOS. To use your own build account, also specify a builder, its key and a positive vendor time limit.
  options: { reason: 'build_invalid_options' },
  // Name an environment variable that holds the build account key.
  key: { reason: 'build_key_required' },
  // The selected provider has no installed builder.
  provider: { reason: 'build_provider_unavailable' },
  // The selected plugin could not load. Check pluginReason.
  load: { reason: 'build_plugin_load_failed' },
  // The provider refused the request before starting a job. Check pluginReason.
  refused: { reason: 'build_not_started' },
  // The provider did not confirm the end of compute. Check the build and job IDs. The vendor still enforces the time limit.
  uncertain: { reason: 'build_end_unconfirmed' },
  // Compute ended but the build or download failed.
  failed: { reason: 'build_run_failed' },
} as const satisfies ReasonTable<'build'>;

export const VERIFICATION = {
  // The builder must return a regular file directly inside its private output directory.
  output: { reason: 'build_output_unavailable' },
  // The caller canceled the build. After download, use artifactPath to retry install.
  canceled: { reason: 'build_canceled' },
  // Device selection failed. Check the connection or select a booted iOS simulator with install, open and snapshot.
  device: { reason: 'build_device_unavailable' },
  // The simulator lease ended. Disconnect, connect again and install the download at artifactPath.
  lease: { reason: 'build_lease_lost' },
  // Install failed or did not identify an iOS bundle in the selected session. Retry install with artifactPath.
  install: { reason: 'build_install_failed' },
  // Open did not capture the installed app without activating the target. The archive is at artifactPath.
  open: { reason: 'build_open_unconfirmed' },
  // The simulator supports prepare but the runner did not confirm the same app in the foreground. The archive is at artifactPath.
  foreground: { reason: 'build_foreground_unconfirmed' },
} as const satisfies ReasonTable<'build'>;
