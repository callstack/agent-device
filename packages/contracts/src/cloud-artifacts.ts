import type { DaemonArtifactType } from '@agent-device/kernel/contracts';
import type { DeviceRotation } from './device-rotation.ts';

const CLOUD_ARTIFACT_KINDS = [
  'video',
  'appium-log',
  'device-log',
  'automation-log',
  'network',
  'provider-session',
  'raw',
] as const;

export type CloudArtifactKind = (typeof CLOUD_ARTIFACT_KINDS)[number];

export type CloudArtifactAvailability = 'ready' | 'pending' | 'unavailable' | 'expired';

export type CloudArtifact = {
  provider: string;
  kind: CloudArtifactKind;
  name: string;
  url?: string;
  providerSessionId?: string;
  providerArtifactId?: string;
  /** The daemon artifact id, when the daemon holds the file: download it through `/artifacts/<id>`. */
  artifactId?: string;
  contentType?: string;
  extension?: string;
  availability?: CloudArtifactAvailability;
  metadata?: Record<string, unknown>;
};

export type CloudArtifactsStatus = 'ready' | 'pending' | 'unavailable';

export type CloudArtifactsResult = {
  provider: string;
  status: CloudArtifactsStatus;
  cloudArtifacts: CloudArtifact[];
  providerSessionId?: string;
  message?: string;
};

export type DaemonArtifactInventoryEntry = {
  id: string;
  // Optional on the wire (see DaemonArtifact.artifactType).
  artifactType?: DaemonArtifactType;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
  expiresAt: string;
  /** Display rotation a screenshot was rendered in; absent when the capture reported none. */
  displayRotation?: DeviceRotation;
  /**
   * Public name of the session that produced the artifact, without a tenant prefix. Present on an
   * artifact the daemon registered outside a request reply, such as a recording kept when its
   * leased session was torn down.
   */
  sessionName?: string;
};

/** A download id that ended. It is listed only to a reader that could download it. */
export type ExpiredDaemonArtifact = {
  id: string;
  filename?: string;
  reason: 'har-expired';
  expiredAt: string;
};

export type DaemonArtifactsResult = {
  source: 'daemon';
  status: 'ready';
  artifacts: DaemonArtifactInventoryEntry[];
  /** Absent when no id of this reader ended lately. */
  expired?: ExpiredDaemonArtifact[];
  message?: string;
};

export type AgentArtifactsResult = CloudArtifactsResult | DaemonArtifactsResult;

export type CloudArtifactsQuery = {
  provider?: string;
  leaseId?: string;
  providerSessionId?: string;
};

export type CloudProviderSessionResult = {
  provider?: string;
  providerSessionId?: string;
  cloudArtifacts?: CloudArtifactsResult;
} & Record<string, unknown>;

/**
 * Return undefined only when this provider implementation does not handle the query.
 * Return a CloudArtifactsResult with status "unavailable" when the provider handled the
 * query but artifact retrieval failed, and "pending" when artifacts are not finalized yet.
 */
export type CloudArtifactProvider = {
  listCloudArtifacts?: (query: CloudArtifactsQuery) => Promise<CloudArtifactsResult | undefined>;
};
