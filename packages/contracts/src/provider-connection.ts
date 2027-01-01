export type ProviderConnectionResource = {
  status: 'verified' | 'configured' | 'deferred' | 'missing';
  name?: string;
  reference?: string;
  platform?: 'android' | 'ios';
  osVersion?: string;
  version?: string;
  availability?: string;
  message?: string;
};

export type ProviderConnectionVerification = {
  provider: string;
  service: string;
  verificationMessage: string;
  project?: { name?: string; reference: string };
  device: ProviderConnectionResource;
  app: ProviderConnectionResource;
};

export type ConnectionProviderCapabilities = {
  leaseKind: 'proxy' | 'direct-device-provider' | 'remote-provider';
  requiresAppAttachment: boolean;
  requiresRemoteDaemon: boolean;
  supportsArtifacts: boolean;
  supportsDeferredAppSelection: boolean;
  supportsDirectPortReverse: boolean;
  usesCloudWebDriverLease: boolean;
  /**
   * The provider leases a cloud-hosted device that bills while held. Its lease requests the same
   * idle window as a proxy or cloud WebDriver lease on each lease-using command, not the daemon
   * default.
   */
  holdsCloudDevice?: boolean;
  /**
   * The provider never stops an idle device that was booked for a fixed time. The daemon of a booked
   * session then keeps its lease until the session's credential ends, at the latest at the booking
   * deadline. It changes nothing for a lease outside a booking.
   */
  keepsIdleBookedDevice?: boolean;
  /** Clear a released connection lease so the next device command can allocate a replacement. */
  forgetsEndedConnectionLease?: boolean;
};
