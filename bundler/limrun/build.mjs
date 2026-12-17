import { fileURLToPath } from 'node:url';
import { build } from 'tsdown';
import { providerPluginWithBundledDependencies } from '@agent-device/build-config';
import { bundledLicenseNotices } from '../../scripts/lib/bundled-license-notices.ts';

await build({
  config: false,
  cwd: fileURLToPath(new URL('../../packages/provider-limrun', import.meta.url)),
  ...providerPluginWithBundledDependencies(
    // The iOS client loads tar-stream. Bundling it, and the pure-JS packages it reaches on Node,
    // keeps its Bare-runtime dependencies (bare-fs and others, about 6.4 MB) out of the install.
    [
      '@limrun/api',
      'tar-stream',
      'streamx',
      'events-universal',
      'fast-fifo',
      'b4a',
      'text-decoder',
    ],
    bundledLicenseNotices(fileURLToPath(new URL('../..', import.meta.url))),
  ),
  dts: true,
  tsconfig: '../../tsconfig.lib.json',
});
