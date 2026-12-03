import type { DaemonArtifact, DaemonResponseData } from '@agent-device/kernel/contracts';
import type { ArtifactOwner } from './tenant-owned-entry.ts';

const CAPTURE_OUTPUT_OWNERSHIP = Symbol('captureOutputOwnership');
type CaptureOutputOwnership = 'daemon' | 'caller';
type CaptureOutputData = DaemonResponseData & {
  [CAPTURE_OUTPUT_OWNERSHIP]?: Readonly<{
    ownership: CaptureOutputOwnership;
    owner: ArtifactOwner;
  }>;
};

/** Producer-owned capture facts stay private when the response is serialized. */
export function withCaptureOutputOwnership(
  data: DaemonResponseData,
  ownership: CaptureOutputOwnership,
  owner: ArtifactOwner,
): DaemonResponseData {
  return { ...data, [CAPTURE_OUTPUT_OWNERSHIP]: { ownership, owner } };
}

export function captureOutputOwnership(
  data: DaemonResponseData,
): CaptureOutputOwnership | undefined {
  const capture: CaptureOutputData = data;
  return capture[CAPTURE_OUTPUT_OWNERSHIP]?.ownership;
}

export function captureOutputOwner(data: DaemonResponseData): ArtifactOwner | undefined {
  const capture: CaptureOutputData = data;
  return capture[CAPTURE_OUTPUT_OWNERSHIP]?.owner;
}

const DAEMON_DELIVERED_ARTIFACT = Symbol('daemonDeliveredArtifact');
type DeliveredArtifact = DaemonArtifact & {
  [DAEMON_DELIVERED_ARTIFACT]?: ArtifactOwner;
};

/**
 * Marks an artifact the daemon produced for the caller itself, such as a remote recording's script
 * version. It is registered for download for `owner` alone, whatever the request's tenant, lease,
 * capture filters, or network marker say. The mark stays private when the response is serialized.
 */
export function asDaemonDeliveredArtifact(
  artifact: DaemonArtifact,
  owner: ArtifactOwner,
): DaemonArtifact {
  const delivered: DeliveredArtifact = artifact;
  delivered[DAEMON_DELIVERED_ARTIFACT] = owner;
  return delivered;
}

/** The owner of a daemon-delivered artifact, or `undefined` for any other artifact. */
export function daemonDeliveredArtifact(
  artifact: DaemonArtifact | undefined,
): ArtifactOwner | undefined {
  const delivered: DeliveredArtifact | undefined = artifact;
  return delivered?.[DAEMON_DELIVERED_ARTIFACT];
}

const screenshotDeliveryPaths = new WeakMap<DaemonArtifact, string>();

/** Keep delivery metadata on the artifact that response views carry to the HTTP reply. */
export function rememberScreenshotDeliveryPath(
  artifact: DaemonArtifact,
  deliveryPath: string,
): void {
  screenshotDeliveryPaths.set(artifact, deliveryPath);
}

export function screenshotWireData(data: DaemonResponseData): DaemonResponseData {
  for (const artifact of Array.isArray(data.artifacts) ? data.artifacts : []) {
    const deliveryPath = screenshotDeliveryPaths.get(artifact);
    if (deliveryPath === undefined) continue;
    return {
      ...data,
      path: deliveryPath,
      ...(data.message === undefined ? {} : { message: `Saved screenshot: ${deliveryPath}` }),
    };
  }
  return data;
}
