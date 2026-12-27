import { test, expect } from 'vitest';
import {
  classifyAndroidHelperContent,
  type AndroidHelperContentRecoveryDecision,
} from '../snapshot-content-recovery.ts';
import { androidUiHierarchyEntries } from '../ui-hierarchy.ts';

// Legacy assertions below check the unusable decision (or its absence); outcome-specific tests
// call classifyAndroidHelperContent directly.
function unusableDecisionFor(
  ...args: Parameters<typeof classifyAndroidHelperContent>
): AndroidHelperContentRecoveryDecision | undefined {
  const result = classifyAndroidHelperContent(...args);
  return result.outcome === 'unusable' ? result.decision : undefined;
}

test('keeps known IME blocking windows instead of falling back to covered app content', () => {
  const decision = unusableDecisionFor(
    helperEntries([
      node({
        windowType: 1,
        packageName: 'org.reactnavigation.playground',
        className: 'android.widget.FrameLayout',
      }),
      node({
        windowType: 2,
        packageName: 'com.google.android.inputmethod.latin',
        className: 'android.widget.FrameLayout',
      }),
      node({
        text: 'Try out your stylus',
        packageName: 'com.google.android.inputmethod.latin',
        className: 'android.widget.TextView',
      }),
      node({
        text: 'Cancel',
        resourceId: 'android:id/closeButton',
        packageName: 'com.google.android.inputmethod.latin',
        className: 'android.widget.Button',
      }),
    ]),
    {
      backend: 'android-helper',
      nodeCount: 4,
      rootPresent: true,
      windowCount: 2,
      captureMode: 'interactive-windows',
    },
    { foregroundAppPackage: 'org.reactnavigation.playground' },
  );

  expect(decision).toBeUndefined();
});

test('rejects helper output with only one meaningful IME node', () => {
  const decision = unusableDecisionFor(
    helperEntries([
      node({
        windowType: 1,
        packageName: 'org.reactnavigation.playground',
        className: 'android.widget.FrameLayout',
      }),
      node({
        text: 'Try out your stylus',
        packageName: 'com.google.android.inputmethod.latin',
        className: 'android.widget.TextView',
      }),
    ]),
    {
      backend: 'android-helper',
      nodeCount: 2,
      rootPresent: true,
      windowCount: 2,
      captureMode: 'interactive-windows',
    },
    { foregroundAppPackage: 'org.reactnavigation.playground' },
  );

  expect(decision?.reason).toBe('content-poor-app-window');
  expect(decision?.diagnostics.helperInputMethodMeaningfulNodeCount).toBe(1);
});

test('rejects helper output with no foreground app or IME content', () => {
  const decision = unusableDecisionFor(
    helperEntries([
      node({
        windowType: 1,
        packageName: 'org.reactnavigation.playground',
        className: 'android.widget.FrameLayout',
      }),
      node({
        text: 'Unrelated overlay',
        packageName: 'com.example.overlay',
        className: 'android.widget.TextView',
      }),
    ]),
    {
      backend: 'android-helper',
      nodeCount: 2,
      rootPresent: true,
      windowCount: 1,
      captureMode: 'interactive-windows',
    },
    { foregroundAppPackage: 'org.reactnavigation.playground' },
  );

  expect(decision?.reason).toBe('content-poor-app-window');
  expect(decision?.diagnostics.helperInputMethodMeaningfulNodeCount).toBe(0);
});

test('keeps a meaningful foreground application surface owned by another package', () => {
  const decision = unusableDecisionFor(
    helperEntries([
      node({
        windowType: 1,
        packageName: 'com.google.android.permissioncontroller',
        className: 'android.widget.FrameLayout',
      }),
      node({
        text: 'Allow access to photos?',
        packageName: 'com.google.android.permissioncontroller',
        className: 'android.widget.TextView',
      }),
      node({
        text: 'Allow',
        resourceId: 'com.android.permissioncontroller:id/permission_allow_button',
        packageName: 'com.google.android.permissioncontroller',
        className: 'android.widget.Button',
      }),
    ]),
    {
      backend: 'android-helper',
      nodeCount: 3,
      rootPresent: true,
      windowCount: 1,
      captureMode: 'interactive-windows',
    },
    { foregroundAppPackage: 'org.reactnavigation.playground' },
  );

  expect(decision).toBeUndefined();
});

test('rejects a status-bar-only capture without window metadata', () => {
  const decision = unusableDecisionFor(
    helperEntries([
      node({
        text: '7:52',
        resourceId: 'com.android.systemui:id/clock',
        packageName: 'com.android.systemui',
        className: 'android.widget.TextView',
      }),
      node({
        text: 'Battery 100 percent',
        resourceId: 'com.android.systemui:id/battery',
        packageName: 'com.android.systemui',
        className: 'android.widget.LinearLayout',
      }),
    ]),
    {
      backend: 'android-helper',
      nodeCount: 2,
      rootPresent: true,
      windowCount: 1,
      captureMode: 'interactive-windows',
    },
  );

  expect(decision?.reason).toBe('system-window-only');
  expect(decision?.diagnostics.helperWindowRootCount).toBe(0);
  expect(decision?.diagnostics.helperSystemUiNodeCount).toBe(2);
  expect(decision?.diagnostics.helperNonSystemMeaningfulNodeCount).toBe(0);
});

test('rejects framework-owned content without window metadata', () => {
  const decision = unusableDecisionFor(
    helperEntries([
      node({
        text: 'System dialog',
        resourceId: 'android:id/message',
        packageName: 'android',
        className: 'android.widget.TextView',
      }),
    ]),
    {
      backend: 'android-helper',
      nodeCount: 1,
      rootPresent: true,
      windowCount: 1,
      captureMode: 'interactive-windows',
    },
  );

  expect(decision?.reason).toBe('system-window-only');
  expect(decision?.diagnostics.helperSystemUiNodeCount).toBe(1);
  expect(decision?.diagnostics.helperNonSystemMeaningfulNodeCount).toBe(0);
});

test('keeps a recognized system dialog without window metadata', () => {
  const decision = unusableDecisionFor(
    helperEntries([
      node({
        text: "Demo isn't responding",
        resourceId: 'android:id/alertTitle',
        packageName: 'com.android.systemui',
        className: 'android.widget.TextView',
      }),
      node({
        text: 'Do you want to close it?',
        resourceId: 'android:id/message',
        packageName: 'com.android.systemui',
        className: 'android.widget.TextView',
      }),
      node({
        text: 'Close app',
        resourceId: 'android:id/button2',
        packageName: 'com.android.systemui',
        className: 'android.widget.Button',
      }),
      node({
        text: 'Wait',
        resourceId: 'android:id/button1',
        packageName: 'com.android.systemui',
        className: 'android.widget.Button',
      }),
    ]),
    {
      backend: 'android-helper',
      nodeCount: 4,
      rootPresent: true,
      windowCount: 1,
      captureMode: 'interactive-windows',
    },
    { foregroundAppPackage: 'com.pagerviewexample' },
  );

  expect(decision).toBeUndefined();
});

test('keeps an ANR dialog whose buttons carry the framework aerr ids', () => {
  // The ANR dialog (`AppNotRespondingDialog`) names its buttons aerr_close and aerr_wait, not
  // button1..3, in every device language.
  const decision = unusableDecisionFor(
    helperEntries([
      node({
        text: 'System UI reagiert nicht',
        resourceId: 'android:id/alertTitle',
        packageName: 'com.android.systemui',
        className: 'android.widget.TextView',
      }),
      node({
        text: 'App schließen',
        resourceId: 'android:id/aerr_close',
        packageName: 'com.android.systemui',
        className: 'android.widget.Button',
      }),
      node({
        text: 'Warten',
        resourceId: 'android:id/aerr_wait',
        packageName: 'com.android.systemui',
        className: 'android.widget.Button',
      }),
    ]),
    {
      backend: 'android-helper',
      nodeCount: 3,
      rootPresent: true,
      windowCount: 1,
      captureMode: 'interactive-windows',
    },
    { foregroundAppPackage: 'com.pagerviewexample' },
  );

  expect(decision).toBeUndefined();
});

test('rejects system chrome inherited under an empty application window', () => {
  const decision = unusableDecisionFor(
    helperEntries([
      node({
        windowType: 1,
        packageName: 'com.pagerviewexample',
        className: 'android.widget.FrameLayout',
      }),
      node({
        text: '5:25',
        packageName: 'com.android.systemui',
        className: 'android.widget.TextView',
      }),
      node({
        text: 'Battery 100 percent',
        packageName: 'com.android.systemui',
        className: 'android.widget.ImageView',
      }),
    ]),
    {
      backend: 'android-helper',
      nodeCount: 3,
      rootPresent: true,
      windowCount: 2,
      captureMode: 'interactive-windows',
    },
    { foregroundAppPackage: 'com.pagerviewexample' },
  );

  expect(decision?.reason).toBe('content-poor-app-window');
  expect(decision?.diagnostics.helperApplicationMeaningfulNodeCount).toBe(0);
  expect(decision?.diagnostics.helperNonSystemMeaningfulNodeCount).toBe(0);
});

function foregroundWindowPackageOf(windows: string[]): string | undefined {
  const result = classifyAndroidHelperContent(helperEntries(windows), {
    backend: 'android-helper',
    nodeCount: windows.length * 2,
    rootPresent: true,
    windowCount: windows.length,
    captureMode: 'interactive-windows',
  });
  return result.outcome === 'unusable' ? undefined : result.foregroundWindowPackage;
}

function window(params: {
  windowType: number;
  packageName: string;
  text: string;
  windowLayer: number;
  windowActive?: boolean;
}): string {
  const { text, ...windowAttributes } = params;
  return node({
    ...windowAttributes,
    className: 'android.widget.FrameLayout',
    children: [
      node({ text, packageName: params.packageName, className: 'android.widget.TextView' }),
    ],
  });
}

test('names the active application window, not a stale one listed first or a system window above it', () => {
  expect(
    foregroundWindowPackageOf([
      window({
        windowType: 3,
        packageName: 'com.android.systemui',
        text: '12:00',
        windowLayer: 9,
        windowActive: true,
      }),
      window({
        windowType: 2,
        packageName: 'com.google.android.inputmethod.latin',
        text: 'Space',
        windowLayer: 8,
      }),
      // A stale session-app window Android kept after the transition: inactive, lower layer.
      window({
        windowType: 1,
        packageName: 'com.android.settings',
        text: 'Network and internet',
        windowLayer: 1,
      }),
      window({
        windowType: 1,
        packageName: 'com.google.android.apps.nexuslauncher',
        text: 'Gmail',
        windowLayer: 2,
        windowActive: true,
      }),
    ]),
  ).toBe('com.google.android.apps.nexuslauncher');
});

test('names no foreground app when only a framework window is active', () => {
  expect(
    foregroundWindowPackageOf([
      window({
        windowType: 1,
        packageName: 'android',
        text: 'Allow?',
        windowLayer: 3,
        windowActive: true,
      }),
      window({
        windowType: 1,
        packageName: 'com.android.settings',
        text: 'Network and internet',
        windowLayer: 1,
      }),
    ]),
  ).toBeUndefined();
});

test('returns a meaningful active system surface (notification shade) faithfully', () => {
  const result = classifyAndroidHelperContent(
    helperEntries([
      node({
        windowType: 3,
        windowActive: true,
        packageName: 'com.android.systemui',
        className: 'android.widget.FrameLayout',
      }),
      node({
        text: 'Wed, Jul 16',
        packageName: 'com.android.systemui',
        className: 'android.widget.TextView',
      }),
      node({
        text: 'Internet',
        resourceId: 'com.android.systemui:id/qs_tile_internet',
        packageName: 'com.android.systemui',
        className: 'android.widget.Switch',
      }),
      node({
        text: 'Manage',
        resourceId: 'com.android.systemui:id/manage_settings',
        packageName: 'com.android.systemui',
        className: 'android.widget.Button',
      }),
    ]),
    {
      backend: 'android-helper',
      nodeCount: 4,
      rootPresent: true,
      windowCount: 1,
      captureMode: 'interactive-windows',
    },
    { foregroundAppPackage: 'com.android.settings' },
  );

  expect(result.outcome).toBe('system-surface-only');
});

test.each(['android', 'com.android.systemui'])(
  'returns a framework-owned application window over the foreground app as a system surface (%s)',
  (packageName) => {
    // ChooserActivity and ResolverActivity run in an application window owned by `android`, while
    // the foreground app below still owns the task, so no node matches the foreground package.
    const result = classifyAndroidHelperContent(
      helperEntries([
        node({
          windowType: 1,
          windowActive: true,
          packageName,
          className: 'android.widget.FrameLayout',
        }),
        node({
          text: 'repro text',
          resourceId: `${packageName}:id/content_preview_text`,
          packageName,
          className: 'android.widget.TextView',
        }),
        node({
          text: 'Copy',
          resourceId: `${packageName}:id/copy`,
          packageName,
          className: 'android.widget.Button',
        }),
        node({
          text: 'Messages',
          resourceId: `${packageName}:id/text1`,
          packageName,
          className: 'android.widget.TextView',
        }),
      ]),
      {
        backend: 'android-helper',
        nodeCount: 4,
        rootPresent: true,
        windowCount: 1,
        captureMode: 'interactive-windows',
      },
      { foregroundAppPackage: 'com.example.app' },
    );

    expect(result.outcome).toBe('system-surface-only');
  },
);

test('rejects an active navigation-bar window with three-button chrome', () => {
  // Back + Home + Recents are 3 meaningful nodes, but they are status/nav chrome: an active
  // nav-bar window is missing-app-content residue, never a usable shade/quick-settings surface.
  const result = classifyAndroidHelperContent(
    helperEntries([
      node({
        windowType: 3,
        windowActive: true,
        packageName: 'com.android.systemui',
        className: 'android.widget.FrameLayout',
        // Chrome identity lives on the container, as on a device: the leaves
        // below carry no marker of their own.
        resourceId: 'com.android.systemui:id/navigation_bar_frame',
        children: [
          node({
            text: 'Back',
            resourceId: 'com.android.systemui:id/back',
            packageName: 'com.android.systemui',
            className: 'android.widget.ImageView',
          }),
          node({
            text: 'Home',
            resourceId: 'com.android.systemui:id/home',
            packageName: 'com.android.systemui',
            className: 'android.widget.ImageView',
          }),
          node({
            text: 'Overview',
            resourceId: 'com.android.systemui:id/recent_apps',
            packageName: 'com.android.systemui',
            className: 'android.widget.ImageView',
          }),
        ],
      }),
    ]),
    {
      backend: 'android-helper',
      nodeCount: 4,
      rootPresent: true,
      windowCount: 1,
      captureMode: 'interactive-windows',
    },
    { foregroundAppPackage: 'com.android.settings' },
  );

  expect(result.outcome).toBe('unusable');
});

test('rejects an active status-chrome window with clock, battery, and signal icons', () => {
  const result = classifyAndroidHelperContent(
    helperEntries([
      node({
        windowType: 3,
        windowActive: true,
        packageName: 'com.android.systemui',
        className: 'android.widget.FrameLayout',
        resourceId: 'com.android.systemui:id/status_bar_container',
        children: [
          node({
            text: '7:52',
            resourceId: 'com.android.systemui:id/clock',
            packageName: 'com.android.systemui',
            className: 'android.widget.TextView',
          }),
          node({
            text: 'Battery 100 percent',
            resourceId: 'com.android.systemui:id/battery',
            packageName: 'com.android.systemui',
            className: 'android.widget.LinearLayout',
          }),
          node({
            text: 'Wifi signal full',
            resourceId: 'com.android.systemui:id/wifi_signal',
            packageName: 'com.android.systemui',
            className: 'android.widget.ImageView',
          }),
        ],
      }),
    ]),
    {
      backend: 'android-helper',
      nodeCount: 4,
      rootPresent: true,
      windowCount: 1,
      captureMode: 'interactive-windows',
    },
    { foregroundAppPackage: 'com.android.settings' },
  );

  expect(result.outcome).toBe('unusable');
});

test('rejects a sparse active system surface below the meaningful-content floor', () => {
  const result = classifyAndroidHelperContent(
    helperEntries([
      node({
        windowType: 3,
        windowActive: true,
        packageName: 'com.android.systemui',
        className: 'android.widget.FrameLayout',
      }),
      node({
        text: '7:52',
        resourceId: 'com.android.systemui:id/clock',
        packageName: 'com.android.systemui',
        className: 'android.widget.TextView',
      }),
    ]),
    {
      backend: 'android-helper',
      nodeCount: 2,
      rootPresent: true,
      windowCount: 1,
      captureMode: 'interactive-windows',
    },
    { foregroundAppPackage: 'com.android.settings' },
  );

  expect(result.outcome).toBe('unusable');
});

test('rejects a content-rich system window that is neither active nor focused', () => {
  const result = classifyAndroidHelperContent(
    helperEntries([
      node({
        windowType: 3,
        packageName: 'com.android.systemui',
        className: 'android.widget.FrameLayout',
      }),
      node({
        text: 'Wed, Jul 16',
        packageName: 'com.android.systemui',
        className: 'android.widget.TextView',
      }),
      node({
        text: 'Internet',
        resourceId: 'com.android.systemui:id/qs_tile_internet',
        packageName: 'com.android.systemui',
        className: 'android.widget.Switch',
      }),
      node({
        text: 'Manage',
        resourceId: 'com.android.systemui:id/manage_settings',
        packageName: 'com.android.systemui',
        className: 'android.widget.Button',
      }),
    ]),
    {
      backend: 'android-helper',
      nodeCount: 4,
      rootPresent: true,
      windowCount: 1,
      captureMode: 'interactive-windows',
    },
    { foregroundAppPackage: 'com.android.settings' },
  );

  expect(result.outcome).toBe('unusable');
});

function helperEntries(nodes: string[]) {
  return androidUiHierarchyEntries(`<hierarchy>${nodes.join('')}</hierarchy>`);
}

function node(options: {
  text?: string;
  resourceId?: string;
  packageName: string;
  className: string;
  windowType?: number;
  windowLayer?: number;
  windowActive?: boolean;
  /** Nested children, so chrome leaves can sit inside their status/nav-bar container as on a device. */
  children?: string[];
}): string {
  const windowAttrs =
    (options.windowType === undefined ? '' : ` window-type="${options.windowType}"`) +
    (options.windowLayer === undefined ? '' : ` window-layer="${options.windowLayer}"`) +
    (options.windowActive === undefined ? '' : ` window-active="${options.windowActive}"`);
  const open = `<node index="0"${windowAttrs} text="${options.text ?? ''}" resource-id="${options.resourceId ?? ''}" class="${options.className}" package="${options.packageName}" visible-to-user="true" enabled="true" bounds="[0,0][100,100]"`;
  return options.children === undefined
    ? `${open} />`
    : `${open}>${options.children.join('')}</node>`;
}
