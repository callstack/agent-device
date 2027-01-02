import { buildEntries } from './scripts/build-entries.ts';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { defineConfig } from 'tsdown';
import { CLI_STARTUP_ROOTS, createCliStartupChunkNamer } from './scripts/lib/cli-startup-chunks.ts';
import { bundledLicenseNotices } from './scripts/lib/bundled-license-notices.ts';
import { jpegDecoderOnly } from './scripts/lib/jpeg-decoder-only.ts';

const typeScriptPackageJsonUrl = pathToFileURL(
  createRequire(import.meta.url).resolve('typescript/package.json'),
);
const { default: getTypeScript7ExePath } = await import(
  new URL('lib/getExePath.js', typeScriptPackageJsonUrl).href
);

const packageJson = JSON.parse(
  fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
) as { version: string };

const publicSdkChunkGroups = [
  [
    'sdk-contracts',
    /packages[\\/]kernel[\\/]src[\\/]contracts\.d\.[cm]?ts$/,
    /packages[\\/]kernel[\\/]src[\\/]contracts\.ts$/,
  ],
  [
    'sdk-errors',
    /packages[\\/]kernel[\\/]src[\\/]errors\.d\.[cm]?ts$/,
    /packages[\\/]kernel[\\/]src[\\/]errors\.ts$/,
  ],
  [
    'sdk-device',
    /packages[\\/]kernel[\\/]src[\\/]device\.d\.[cm]?ts$/,
    /packages[\\/]kernel[\\/]src[\\/]device\.ts$/,
  ],
  [
    'sdk-snapshot',
    /packages[\\/]kernel[\\/]src[\\/]snapshot\.d\.[cm]?ts$/,
    /packages[\\/]kernel[\\/]src[\\/]snapshot\.ts$/,
  ],
  ['sdk-io', /src[\\/]io\.d\.[cm]?ts$/, /src[\\/]io\.ts$/],
  [
    'sdk-selectors',
    /packages[\\/]selectors[\\/]src[\\/](?:ast|internal[\\/](?:parse|resolve))\.d\.[cm]?ts$/,
    /packages[\\/]selectors[\\/]src[\\/](?:ast|internal[\\/](?:parse|resolve))\.ts$/,
  ],
  [
    'sdk-batch',
    /packages[\\/]command-registry[\\/]src[\\/]batch-policy\.d\.[cm]?ts$/,
    /packages[\\/]command-registry[\\/]src[\\/]batch-policy\.ts$/,
  ],
  [
    'sdk-batch-runner',
    /packages[\\/]command-registry[\\/]src[\\/]batch\.d\.[cm]?ts$/,
    /packages[\\/]command-registry[\\/]src[\\/]batch\.ts$/,
  ],
  ['sdk-finders', /src[\\/]finders\.d\.[cm]?ts$/, /src[\\/]finders\.ts$/],
  [
    'sdk-remote-config',
    /packages[\\/]remote[\\/]src[\\/]remote-config-schema\.d\.[cm]?ts$/,
    /packages[\\/]remote[\\/]src[\\/]remote-config-schema\.ts$/,
  ],
] as const;

const sourcePath = (file: string) => fileURLToPath(new URL(file, import.meta.url));

// Every way into the build, and the informational commands that skip the full CLI.
const cliStartupConsumers = [
  ...Object.values(buildEntries),
  'src/cli/help-output.ts',
  'src/cli/process-entry.ts',
  'src/cli/resolve-cli-options.ts',
  'src/commands/schema/cli-help-overview.ts',
  'src/commands/schema/cli-help.ts',
  'packages/host-kit/src/version.ts',
];

// The package check finds these chunks by name when it traces the informational commands.
const tracedStartupChunks = new Map([
  [sourcePath('src/cli.ts'), 'cli'],
  [sourcePath('src/cli/resolve-cli-options.ts'), 'resolve-cli-options'],
  [sourcePath('packages/host-kit/src/internal/host-process.ts'), 'host-process'],
  [sourcePath('packages/host-kit/src/internal/exec.ts'), 'exec'],
]);

export default defineConfig({
  entry: buildEntries,
  deps: {
    alwaysBundle: [/^@agent-device\//],
    onlyBundle: [
      'b4a',
      'events-universal',
      'fast-fifo',
      'ignore',
      'ipaddr.js',
      'ip-address',
      'jpeg-js',
      'pend',
      'pngjs',
      'smart-buffer',
      'socks',
      'streamx',
      'tar-stream',
      'text-decoder',
      'yaml',
      'yauzl',
    ],
  },
  inputOptions: {
    // A build with missing workspace links resolves nothing under `alwaysBundle` and emits the
    // specifiers as externals instead. That is how 0.20.4 shipped an unresolvable
    // `@agent-device/ad-script` import: rolldown warned, exited 0, and `prepack` packed the result.
    // An unresolved import in a bundle that is supposed to inline its workspace is never a warning.
    onLog(level, log, handler) {
      if (log.code === 'UNRESOLVED_IMPORT') {
        throw new Error(
          `${log.message}\nRun \`pnpm install\` to restore workspace links: unresolved imports would ship as unresolvable externals.`,
        );
      }
      handler(level, log);
    },
  },
  format: 'esm',
  platform: 'node',
  target: 'es2022',
  outDir: 'dist/src',
  tsconfig: 'tsconfig.lib.json',
  define: {
    __AGENT_DEVICE_VERSION__: JSON.stringify(packageJson.version),
    __OWNER_FILES__: 'false',
  },
  shims: true,
  hash: false,
  outputOptions(options) {
    // npm sorts paths before packing. Keep related chunks next to each other in gzip's window
    // without changing Rolldown's lazy boundaries or moving files relative to import.meta.url.
    const groups = new Map<string, { prefix: string; next: number }>();
    options.chunkFileNames = ({ name, moduleIds }) => {
      // SDK declarations reference their named siblings, including the corresponding JS chunks.
      if (name.endsWith('.d')) return '[name].d.ts';
      // The startup trace, JPEG decoder test and platform checks locate these chunks by name.
      if (/^(process-entry|resolve-cli-options|cli|host-process|exec|screenshot-image)$/.test(name))
        return '[name].js';
      if (/^(sdk|agent-browser|vega|cli-shared)-/.test(name)) return '[name].js';
      const owner = moduleIds[0]?.match(/[\\/]packages[\\/]([^\\/]+)[\\/]src[\\/]/)?.[1] ?? '';
      let group = groups.get(owner);
      if (!group) {
        group = { prefix: groups.size.toString(36).padStart(2, '0'), next: 0 };
        groups.set(owner, group);
      }
      return `c${group.prefix}${(group.next++).toString(36).padStart(2, '0')}.js`;
    };
    options.codeSplitting = {
      groups: [
        ...publicSdkChunkGroups.flatMap(([name, dtsTest, jsTest]) => [
          { test: dtsTest, name: `${name}.d` },
          { test: jsTest, name },
        ]),
        // The plugin contract and the host, format-backend and native-execution types it names
        // share this chunk with the replay contracts. Split across two chunks, one declaration file
        // lands in both and TypeScript sees two unrelated types with the same name, so a consumer
        // cannot pass a plugin from one public entry into another entry's function.
        {
          test: /packages[\\/](?:contracts[\\/]src[\\/](?:provider-connection|replay-backend)|plugins[\\/]src[\\/](?:contract|host|replay-backend))\.d\.[cm]?ts$/,
          name: 'sdk-replay-backend.d',
        },
        // Dependencies get their own name. Pulled in here, they would join the first consumer's chunk.
        {
          test: /(?<!\.d)\.ts$/,
          name: createCliStartupChunkNamer(
            CLI_STARTUP_ROOTS.map(sourcePath),
            cliStartupConsumers.map(sourcePath),
            tracedStartupChunks,
          ),
          includeDependenciesRecursively: false,
        },
      ],
    };
  },
  outExtensions: () => ({ js: '.js', dts: '.d.ts' }),
  minify: true,
  plugins: [jpegDecoderOnly(), bundledLicenseNotices(import.meta.dirname)],
  dts: {
    tsgo: {
      path: getTypeScript7ExePath(),
    },
  },
});
