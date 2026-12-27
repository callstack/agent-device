import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { resolveRemoteConfigProfile } from '../remote-config.ts';
import { resolveRemoteConfigPath } from '../remote-config-core.ts';
import { mkdtempForTestSync } from '@agent-device/test-kit';

test('public remote-config helpers resolve file paths and merged profiles', () => {
  const root = mkdtempForTestSync('agent-device-remote-config-public-');
  try {
    const configDir = path.join(root, 'profiles');
    const projectRoot = path.join(root, 'project');
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(projectRoot, { recursive: true });

    const configPath = path.join(configDir, 'demo.remote.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        platform: 'ios',
        metroProjectRoot: '../project',
        metroKind: 'repack',
        metroPublicBaseUrl: 'https://public.example.test',
      }),
      'utf8',
    );

    const env = {
      AGENT_DEVICE_METRO_PREPARE_PORT: '9090',
    };

    assert.equal(resolveRemoteConfigPath({ configPath, cwd: root, env }), configPath);

    assert.deepEqual(resolveRemoteConfigProfile({ configPath, cwd: root, env }), {
      resolvedPath: configPath,
      profile: {
        platform: 'ios',
        metroProjectRoot: projectRoot,
        metroKind: 'repack',
        metroPublicBaseUrl: 'https://public.example.test',
        metroPreparePort: 9090,
      },
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a whitespace-only lease provider is absent from a remote profile', () => {
  const root = mkdtempForTestSync('agent-device-remote-config-blank-provider-');
  const configPath = path.join(root, 'remote.json');
  const daemonBaseUrl = 'https://daemon.example.test';
  fs.writeFileSync(configPath, JSON.stringify({ daemonBaseUrl, leaseProvider: '  ' }));

  const { profile } = resolveRemoteConfigProfile({ configPath, cwd: root, env: {} });

  assert.deepEqual(profile, { daemonBaseUrl });
});

test('environment defaults resolve relative and home-relative path fields', () => {
  const root = mkdtempForTestSync('agent-device-remote-config-env-paths-');
  try {
    const fakeHome = path.join(root, 'home');
    const workDir = path.join(root, 'workspace');
    const configPath = path.join(root, 'remote.json');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({ platform: 'ios' }), 'utf8');

    const { profile } = resolveRemoteConfigProfile({
      configPath,
      cwd: workDir,
      env: {
        HOME: fakeHome,
        AGENT_DEVICE_STATE_DIR: './state',
        AGENT_DEVICE_METRO_PROJECT_ROOT: '../project',
        AGENT_DEVICE_METRO_RUNTIME_FILE: '~/runtime/metro.json',
      },
    });

    assert.equal(profile.stateDir, path.join(workDir, 'state'));
    assert.equal(profile.metroProjectRoot, path.join(root, 'project'));
    assert.equal(profile.metroRuntimeFile, path.join(fakeHome, 'runtime', 'metro.json'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
