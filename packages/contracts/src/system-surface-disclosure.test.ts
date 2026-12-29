import { expect, test } from 'vitest';
import {
  ANDROID_SYSTEM_SURFACE_DISCLOSURE,
  systemSurfaceDisclosure,
} from './system-surface-disclosure.ts';

/**
 * The wrapper dispatches per kind, so every `IosSystemSurfaceKind` arm must reach the registered
 * host's sentence — a missing arm would silently drop the disclosure for that kind on every
 * selector-backed consumer (find/wait/get/is).
 */
test('the disclosure wrapper covers every iOS kind, including in-app-purchase', () => {
  expect(
    systemSurfaceDisclosure({ bundleId: 'com.apple.SafariViewService', kind: 'web-auth' }),
  ).toContain('a system web sign-in sheet');
  expect(
    systemSurfaceDisclosure({ bundleId: 'com.apple.PassbookUIService', kind: 'payment' }),
  ).toContain('the system Apple Pay sheet');
  expect(
    systemSurfaceDisclosure({
      bundleId: 'com.apple.ios.StoreKitUIService',
      kind: 'in-app-purchase',
    }),
  ).toContain('the system App Store purchase sheet');
  expect(systemSurfaceDisclosure(undefined)).toBeUndefined();
  expect(systemSurfaceDisclosure({ kind: 'android-system-overlay' })).toBe(
    ANDROID_SYSTEM_SURFACE_DISCLOSURE,
  );
});
