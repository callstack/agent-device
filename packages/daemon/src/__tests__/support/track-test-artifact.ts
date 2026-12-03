import {
  type DownloadableArtifactRegistration,
  trackDownloadableArtifact,
} from '../../resources/artifact-tracking.ts';

/** Registers an artifact for a producer named by its tenant and lease verifier; both default to none. */
export function trackTestArtifact({
  tenantId,
  leaseVerifier = null,
  ...registration
}: Omit<DownloadableArtifactRegistration, 'owner'> & {
  tenantId?: string;
  leaseVerifier?: string | null;
}): string {
  return trackDownloadableArtifact({ ...registration, owner: { tenantId, leaseVerifier } });
}
