import { vi } from 'vitest';

// Unit tests must be hermetic with respect to the host's Xcode. The local simctl provider reads the
// selected Xcode's `simctl` wrapper and the installed CoreSimulator, and calls the binary directly
// when first launch is redundant. A host with Xcode 26 selected and a newer Xcode installed would
// so change the `xcrun` argv that suites assert. Every suite keeps the wrapper by default.
// `simctl-launch.test.ts` registers its own mock, and `simctl-wrapper.test.ts` unmocks the module.
vi.mock('../core/simctl-wrapper.ts', () => ({
  CORE_SIMULATOR_SIMCTL: undefined,
  developerDirWithRedundantFirstLaunch: () => undefined,
}));
