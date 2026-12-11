import {
  getProviderPluginDeclaration,
  providerPluginAdmission,
  providerPluginDeclarations,
} from '@agent-device/contracts/provider-plugin-catalog';
import { firstPartyPluginPackages } from '@agent-device/contracts/plugin-installation';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';
import { providerPluginHelp, providerPluginInstallCommand } from './provider-plugin-catalog.ts';

const NIGHTLY_0_22 = '0.22.0-nightly-0-22.20261118.187';
const MAIN_NIGHTLY_0_22 = '0.22.0-nightly.20261118.186';

/** The rows for plugins this repository publishes; a vetted external plugin pins a release. */
function inRepoDeclarations() {
  return providerPluginDeclarations().filter((plugin) => plugin.release === undefined);
}

function declaration(provider: string) {
  const found = getProviderPluginDeclaration(provider);
  assert.ok(found, `Expected ${provider} in the provider plugin catalog`);
  return found;
}

test.each([NIGHTLY_0_22, MAIN_NIGHTLY_0_22])(
  '0.22 nightly core %s suggests a CLI-matched install',
  (coreVersion) => {
    for (const { provider } of inRepoDeclarations()) {
      assert.equal(
        providerPluginInstallCommand(declaration(provider), coreVersion),
        `agent-device plugins add @agent-device/${provider}`,
      );
    }
  },
);

test('a vetted external plugin installs its pinned release on every core', () => {
  for (const coreVersion of [NIGHTLY_0_22, MAIN_NIGHTLY_0_22, '0.22.0-dev', '0.22.1', '0.0.0']) {
    assert.equal(
      providerPluginInstallCommand(declaration('runcloud'), coreVersion),
      'agent-device plugins add @run-cloud/agent-device@0.2.0-next.4',
    );
  }
  // It is not published by this repository, so the release install-hint check leaves it out.
  assert.ok(!firstPartyPluginPackages().includes('@run-cloud/agent-device'));
});

test('a 0.22 source checkout names the nightly tag', () => {
  assert.equal(
    providerPluginInstallCommand(declaration('browserstack'), '0.22.0-dev'),
    'agent-device plugins add @agent-device/browserstack@nightly-0.22',
  );
});

test('published or unknown cores keep the plain package in help', () => {
  for (const coreVersion of ['0.21.40-nightly.20261118.186', '0.22.0', '0.0.0']) {
    assert.equal(
      providerPluginInstallCommand(declaration('aws-device-farm'), coreVersion),
      'agent-device plugins add @agent-device/aws-device-farm',
      `core ${coreVersion} must not name a release it cannot match`,
    );
  }
});

test('stable cores use the stable provider packages', () => {
  for (const provider of ['testmu', 'revyl', 'webos', 'tizen']) {
    assert.equal(
      providerPluginInstallCommand(declaration(provider), '0.21.39'),
      `agent-device plugins add @agent-device/${provider}`,
    );
  }
});

test('the catalog exposes every row, so the release check sees every install hint', () => {
  const declarations = providerPluginDeclarations();
  assert.deepEqual(
    inRepoDeclarations().map((plugin) => plugin.package),
    inRepoDeclarations().map((plugin) => `@agent-device/${plugin.provider}`),
  );
  // The release install-hint check reads this list, so a lookup answers for every row it names.
  for (const plugin of declarations) {
    assert.equal(getProviderPluginDeclaration(plugin.provider), plugin);
  }
});

test('the catalog names which plugin providers a route must admit itself', () => {
  // Limrun is the one provider the core ships no runtime for, so a route driving its connection
  // refuses it without the plugin. Every other row keeps the route's own admission.
  assert.equal(providerPluginAdmission('limrun'), 'provider');
  for (const provider of [
    'adc',
    'aws-device-farm',
    'browserstack',
    'revyl',
    'testmu',
    'webos',
    'tizen',
  ]) {
    assert.equal(providerPluginAdmission(provider), 'route', provider);
  }
  assert.equal(providerPluginAdmission(undefined), 'route');
  assert.equal(providerPluginAdmission('unknown-provider'), 'route');
});

test('help gives nightly and stable users the same plugin selectors as recovery', () => {
  const nightly = providerPluginHelp(NIGHTLY_0_22);
  const stable = providerPluginHelp('0.22.0');
  for (const provider of ['browserstack', 'aws-device-farm']) {
    assert.ok(nightly.includes(`connect ${provider}; @agent-device/${provider})`));
    assert.ok(stable.includes(`connect ${provider}; @agent-device/${provider})`));
  }
  assert.ok(nightly.includes(`TestMu AI (connect testmu; @agent-device/testmu)`));
});

test('every publishable workspace plugin is a first-party package that a bare install pins', () => {
  const packagesDir = fileURLToPath(new URL('../../packages/', import.meta.url));
  const publishedPlugins = fs
    .readdirSync(packagesDir)
    .map((entry) => path.join(packagesDir, entry, 'package.json'))
    .filter((manifest) => fs.existsSync(manifest))
    .map((manifest) => JSON.parse(fs.readFileSync(manifest, 'utf8')))
    .filter((manifest) => manifest.private !== true && manifest.exports?.['./agent-device'])
    .map((manifest) => manifest.name as string)
    .sort();
  assert.ok(publishedPlugins.includes('@agent-device/adc'));
  const firstParty = new Set(firstPartyPluginPackages());
  assert.deepEqual(
    publishedPlugins.filter((name) => !firstParty.has(name)),
    [],
    'Add each published plugin to its catalog in @agent-device/contracts, or a bare plugins add resolves npm latest',
  );
});
