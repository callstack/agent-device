import { beforeEach, expect, test, vi } from 'vitest';

// Root composition owns the rule that only a local claim on an Android device stops the host's
// snapshot-helper route. A lease closes its own route before it ends, so a leased session's close
// stops nothing here. The daemon never names this leaf: it calls the composed
// `platformResourceCleanup` port, so the rule is pinned here against the real composed module over
// the mocked mechanics leaf.
const mockStopAndroidHostSnapshotHelperSession = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@agent-device/platform-android/mechanics', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/platform-android/mechanics')>();
  return {
    ...actual,
    stopAndroidHostSnapshotHelperSession: mockStopAndroidHostSnapshotHelperSession,
  };
});

import {
  ANDROID_EMULATOR,
  IOS_SIMULATOR,
  createLiveTestHostEnvironment,
} from '@agent-device/test-kit';
import { createPlatformResourceCleanup } from '../../platform-runtime-resource-cleanup.ts';

const platformResourceCleanup = createPlatformResourceCleanup(createLiveTestHostEnvironment());

beforeEach(() => {
  vi.clearAllMocks();
});

test('a local claim on an Android device stops the host snapshot helper route', async () => {
  await platformResourceCleanup.stopSnapshotHelper(ANDROID_EMULATOR, 'local-claim');

  expect(mockStopAndroidHostSnapshotHelperSession).toHaveBeenCalledExactlyOnceWith(
    ANDROID_EMULATOR,
  );
});

test('a leased Android session leaves every helper route to its lease', async () => {
  await platformResourceCleanup.stopSnapshotHelper(ANDROID_EMULATOR, 'lease');

  expect(mockStopAndroidHostSnapshotHelperSession).not.toHaveBeenCalled();
});

test('the composed cleanup names no snapshot helper for a non-Android device', async () => {
  await platformResourceCleanup.stopSnapshotHelper(IOS_SIMULATOR, 'local-claim');

  expect(mockStopAndroidHostSnapshotHelperSession).not.toHaveBeenCalled();
});

test('a failed Android open stops the helper its launch observation may have kept', async () => {
  await platformResourceCleanup.stopKeptExecutionHost(ANDROID_EMULATOR);

  expect(mockStopAndroidHostSnapshotHelperSession).toHaveBeenCalledExactlyOnceWith(
    ANDROID_EMULATOR,
  );
});
