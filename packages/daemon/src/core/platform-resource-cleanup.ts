import type { DeviceInfo } from '@agent-device/kernel/device';

/**
 * Who holds the device a closing session used: a local claim on a host device, or a lease. A lease
 * owns its helper route and closes it before the lease ends, so only a local claim stops the host's.
 */
type SnapshotHelperOwner = 'local-claim' | 'lease';

/** Platform-owned resource finalization invoked by neutral daemon orchestration. */
export type PlatformResourceCleanup = Readonly<{
  /** Stops the helper the closing owner holds on this device, and nothing another owner holds. */
  stopSnapshotHelper(device: DeviceInfo, owner: SnapshotHelperOwner): Promise<void>;
  closeManagedBrowser(
    params: Readonly<{
      /** The web session device whose browser closes; its id carries the backend key. */
      device: DeviceInfo;
      stateDir: string;
      /** The backend keys of the published web sessions. */
      openSessionNames: () => readonly string[];
    }>,
  ): Promise<void>;
  cleanupSessionlessExecutionHost(device: DeviceInfo): Promise<void>;
  /**
   * After a failed open, stops an execution host that an earlier `close` on this device or the open
   * itself may have kept.
   */
  stopKeptExecutionHost(device: DeviceInfo): Promise<void>;
  retainExecutionHostAfterClose(params: {
    device: DeviceInfo;
    shutdownRequested: boolean;
    hasScreenRecording: boolean;
    /** True when the lease is not kept on close, or when its close decision could not be inspected. */
    leaseWillEnd: boolean;
  }): boolean;
}>;
