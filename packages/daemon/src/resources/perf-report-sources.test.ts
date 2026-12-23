import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { trackTestArtifact } from '../__tests__/support/track-test-artifact.ts';
import { makeIosSession } from '../__tests__/support/session-factories.ts';
import { makeSessionStore } from '../__tests__/support/store-factory.ts';
import { cleanupDownloadableArtifact } from './artifact-tracking.ts';
import { retainPerfReportSource } from './perf-report-sources.ts';

const owner = { tenantId: undefined, leaseVerifier: null };

test('a retained CPU profile lives until its session retires, or until its download id ends', () => {
  const store = makeSessionStore('perf-report-sources-');
  const directory = mkdtempForTestSync('perf-report-sources-files-');
  const profile = (name: string) => {
    const file = path.join(directory, name);
    fs.writeFileSync(file, name);
    return file;
  };
  const [first, second, served, other] = ['first', 'second', 'served', 'other'].map(profile);
  const ref = store.publish('one', makeIosSession('one'));
  const otherRef = store.publish('two', makeIosSession('two'));
  for (const file of [first!, second!, served!])
    store.releaseAtRetirement(ref, retainPerfReportSource(file, owner));
  store.releaseAtRetirement(otherRef, retainPerfReportSource(other!, owner));
  const id = trackTestArtifact({
    artifactPath: served!,
    artifactType: 'performance',
    deleteAfterDownload: false,
  });

  store.retire(ref);

  expect([first, second, served, other].map((file) => fs.existsSync(file!))).toEqual([
    false,
    false,
    true,
    true,
  ]);
  cleanupDownloadableArtifact(id);
  expect(fs.existsSync(served!)).toBe(false);
  store.retire(otherRef);
  expect(fs.existsSync(other!)).toBe(false);
});
