import fs from 'node:fs';
import path from 'node:path';
import { pluginSource } from '@agent-device/test-kit';
import { deviceRouterVendorVersions } from '@agent-device/contracts/plugin-installation';

/** The provider fields that make a fixture vendor plugin eligible for a cloud booking. */
export const hostedVendorSource = `hostedAttachment: {
  inspect: () => ({ target: 'mobile', assignment: 'device' }),
  bind: async () => { throw new Error('unused'); },
},`;

const VERSION = '0.22.1';
const PROVIDERS: Readonly<Record<string, string>> = {
  '@agent-device/adc': 'adc',
  '@agent-device/limrun': 'limrun',
  '@agent-device/revyl': 'revyl',
  '@run-cloud/agent-device': 'runcloud',
};

/**
 * Stands in for npm in the staged project: `npm view` answers with the router's manifest, and
 * `npm install` writes the router package and its hosted vendor plugins, hoisted, each at the
 * version the router pins.
 */
export async function installRouterPackage(
  _command: string,
  argv: readonly string[],
  options?: { cwd?: string },
) {
  const vendors = deviceRouterVendorVersions(VERSION);
  const manifest = { name: '@agent-device/router', version: VERSION, dependencies: vendors };
  if (argv[0] === 'view') return { stdout: JSON.stringify(manifest), stderr: '', exitCode: 0 };
  const modules = path.join(options!.cwd!, 'node_modules');
  fs.mkdirSync(path.join(modules, '@agent-device', 'router'), { recursive: true });
  fs.writeFileSync(
    path.join(modules, '@agent-device', 'router', 'package.json'),
    JSON.stringify(manifest),
  );
  for (const [name, version] of Object.entries(vendors)) {
    const id = PROVIDERS[name]!;
    const directory = path.join(modules, name);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
      path.join(directory, 'package.json'),
      JSON.stringify({
        name,
        version,
        type: 'module',
        'agent-device': { apiVersion: 3, provider: id },
        exports: { './agent-device': { import: './plugin.mjs' } },
      }),
    );
    fs.writeFileSync(
      path.join(directory, 'plugin.mjs'),
      pluginSource(id, { extra: hostedVendorSource }),
    );
  }
  return { stdout: '', stderr: '', exitCode: 0 };
}
