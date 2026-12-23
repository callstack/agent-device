import fs from 'node:fs';
import { outputFileIdentity } from '@agent-device/host-kit/file';
import { runtimeSlot } from '@agent-device/host-kit/runtime-slots';
import type { DaemonRequest } from '../core/daemon-request.ts';
import type { ArtifactOwner } from '../core/tenant-owned-entry.ts';
import {
  assertDownloadablePerformanceOwner,
  assertRequestOwnsCapture,
  releaseDaemonFile,
} from './artifact-tracking.ts';

type RetainedSource = {
  output: string;
  birthtimeMs: number;
  owner: ArtifactOwner;
};

const RETAINED_SOURCES_SLOT = Symbol('perfReportSources');
const retainedSources = () =>
  runtimeSlot(RETAINED_SOURCES_SLOT, () => new Map<string, RetainedSource>());

/** Keeps the owner of a daemon-owned report source. The returned release also removes the source. */
export function retainPerfReportSource(source: string, owner: ArtifactOwner): () => void {
  const canonical = fs.realpathSync(source);
  const stat = fs.statSync(canonical);
  const sources = retainedSources();
  sources.set(canonical, {
    output: outputFileIdentity(stat),
    birthtimeMs: stat.birthtimeMs,
    owner,
  });
  return () => {
    sources.delete(canonical);
    releaseDaemonFile(source);
  };
}

/** Checks both resolved paths and source identities, including renamed or aliased sources. */
export function assertTrackedPerformanceSourceLease(
  canonical: string,
  source: fs.Stats,
  req: Pick<DaemonRequest, 'internal' | 'meta' | 'flags'>,
): void {
  const identity = outputFileIdentity(source);
  for (const [retainedPath, entry] of retainedSources()) {
    if (
      canonical === retainedPath ||
      (identity === entry.output && source.birthtimeMs === entry.birthtimeMs)
    ) {
      assertRequestOwnsCapture(entry.owner, req, 'Performance capture');
    }
  }
  assertDownloadablePerformanceOwner(identity, req);
}
