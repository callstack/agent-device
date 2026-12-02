import { test, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { resolveInstallSource } from '../install-source-resolution.ts';
import { trackUploadedArtifact } from '../../resources/artifact-tracking.ts';
import type { DaemonRequest } from '../../core/daemon-request.ts';
import { mkdtempForTestSync } from '@agent-device/test-kit';

function makeRequest(meta?: DaemonRequest['meta']): DaemonRequest {
  return {
    token: 't',
    session: 'default',
    command: 'install_source',
    positionals: [],
    flags: { platform: 'android' },
    internal: {
      admittedArtifactScope: {
        principal: 'local',
        owner: { tenantId: undefined, leaseVerifier: null },
      },
    },
    meta,
  };
}

test('resolveInstallSource uses uploaded artifact path for uploaded path sources', () => {
  const tempRoot = mkdtempForTestSync('agent-device-install-source-upload-');
  const artifactPath = path.join(tempRoot, 'Sample.apk');
  fs.writeFileSync(artifactPath, 'apk-binary');
  const uploadedArtifactId = trackUploadedArtifact({
    owner: { tenantId: undefined, leaseVerifier: null },
    artifactPath,
    tempDir: tempRoot,
  });

  const resolved = resolveInstallSource(
    makeRequest({
      uploadedArtifactId,
      installSource: {
        kind: 'path',
        path: '/Users/dev/Downloads/Sample.apk',
      },
    }),
    { tenantId: undefined, leaseVerifier: null },
  );

  expect(resolved.source.kind).toBe('path');
  if (resolved.source.kind === 'path') {
    expect(resolved.source.path).toBe(artifactPath);
  }

  resolved.cleanup();
  expect(fs.existsSync(tempRoot)).toBe(false);
});

test('resolveInstallSource leaves URL sources unchanged even when upload metadata exists', () => {
  const resolved = resolveInstallSource(
    makeRequest({
      uploadedArtifactId: 'upload-123',
      installSource: {
        kind: 'url',
        url: 'https://example.com/app.apk',
        headers: {},
      },
    }),
    { tenantId: undefined, leaseVerifier: null },
  );

  expect(resolved.source).toEqual({
    kind: 'url',
    url: 'https://example.com/app.apk',
    headers: {},
  });
  resolved.cleanup();
});

test('resolveInstallSource rejects a source kind it cannot materialize', () => {
  expect(() =>
    resolveInstallSource(
      makeRequest({
        installSource: {
          kind: 'github-actions-artifact',
          owner: 'acme',
          repo: 'mobile',
          artifactId: 1234567890,
        } as never,
      }),
      { tenantId: undefined, leaseVerifier: null },
    ),
  ).toThrow(/must be "url" or "path"/);
});

test('resolveInstallSource refuses an unknown upload id rather than reading the wire path', () => {
  expect(() =>
    resolveInstallSource(
      makeRequest({
        uploadedArtifactId: 'not-a-real-upload',
        installSource: { kind: 'path', path: '/etc/passwd' },
      }),
      { tenantId: undefined, leaseVerifier: null },
    ),
  ).toThrow();
});
