// Real archived device trees, regenerated from a device and never hand-edited (a
// hand-written id is how a fixture stops proving anything). Static import, not an
// `fs` read: it typechecks each tree against `RawSnapshotNode[]`.
import deviceNameDialogCapture from './fixtures/android-device-name-dialog.raw.json' with { type: 'json' };
import imeCapture from './fixtures/android-ime-capture.raw.json' with { type: 'json' };
import qsShadeCapture from './fixtures/android-qs-shade-capture.raw.json' with { type: 'json' };
import {
  buildUiHierarchySnapshot,
  androidUiHierarchyEntries,
  parseUiHierarchyTree,
  createAndroidSnapshotCapture,
  buildAndroidSnapshotClickabilityEvidence,
  type AndroidUiHierarchy,
  type AndroidUiHierarchySnapshotOptions,
} from './mechanics.ts';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import { buildAndroidScreenReaderOrderEvidence } from './snapshot-screen-reader-order.ts';

/**
 * Reconstructs the `AndroidUiHierarchy` tree `buildUiHierarchySnapshot` expects
 * (see `packages/platform-android/src/ui-hierarchy.ts`) from a flat `RawSnapshotNode[]`
 * fixture that carries `index`/`parentIndex` (the shape Android capture
 * fixtures already use throughout the test suite). Only the fields the walker
 * actually reads for its inclusion decisions
 * (`shouldIncludeAndroidNode`/`shouldIncludeStructuralAndroidNode`) are
 * threaded through: `type`, `identifier`, `label`, `value`, `hittable`,
 * `visibleToUser`, `rect`, plus `bundleId` -> `packageName` (echoed back onto
 * the walked output as `bundleId`, which the chrome/divergence classifiers key
 * on). `depth`/`parentIndex` on the tree node itself are vestigial (the walker
 * tracks depth and parent via its own recursion, never `node.depth`), so they
 * are not populated here.
 */
function rawFixtureToTreeNode(raw: RawSnapshotNode): AndroidUiHierarchy {
  return {
    type: raw.type ?? null,
    label: raw.label ?? null,
    value: raw.value ?? null,
    passiveFacts: {},
    identifier: raw.identifier ?? null,
    packageName: raw.bundleId ?? null,
    rect: raw.rect,
    // Fixtures speak the public projection; split it back into the two facts the tree stores.
    clickable: raw.hittable === true,
    focusable: false,
    visibleToUser: raw.visibleToUser,
    depth: 0,
    children: [],
  };
}

function rawFixtureToAndroidTree(rawNodes: RawSnapshotNode[]): AndroidUiHierarchy {
  const root: AndroidUiHierarchy = {
    type: null,
    label: null,
    value: null,
    passiveFacts: {},
    identifier: null,
    packageName: null,
    clickable: false,
    focusable: false,
    depth: -1,
    children: [],
  };
  const byIndex = new Map<number, AndroidUiHierarchy>(
    rawNodes.map((raw) => [raw.index, rawFixtureToTreeNode(raw)]),
  );
  for (const raw of rawNodes) {
    const node = byIndex.get(raw.index);
    if (!node) continue;
    const parent = raw.parentIndex !== undefined ? byIndex.get(raw.parentIndex) : undefined;
    (parent ?? root).children.push(node);
  }
  return root;
}

/**
 * Runs a `RawSnapshotNode[]` fixture through the REAL non-raw Android walk
 * (`buildUiHierarchySnapshot(..., { raw: false })`), the same drop+reparent
 * pass a device `snapshot` capture applies before nodes ever reach
 * `collectSettleChromeRefs` / the replay divergence screen builder. Unlabeled,
 * non-hittable, generic-id structural nodes (`shouldIncludeStructuralAndroidNode`)
 * are dropped and their children re-parented upward — so fixtures built this
 * way reproduce production's inclusion decisions exactly, instead of hand-
 * simulating only the `status_bar*`/`navigation_bar*` wrapper removal.
 */
export function walkNonRawAndroidFixture(rawNodes: RawSnapshotNode[]): RawSnapshotNode[] {
  const tree = rawFixtureToAndroidTree(rawNodes);
  return buildUiHierarchySnapshot(tree, undefined, { raw: false }).nodes;
}

/**
 * Runs a fixture through the REAL interactive-only walk — the shape `--settle`
 * and `wait stable` consume, since their loop captures with
 * `interactiveOnly: true` (`stable-capture.ts`).
 */
export function walkInteractiveOnlyAndroidFixture(rawNodes: RawSnapshotNode[]): RawSnapshotNode[] {
  const tree = rawFixtureToAndroidTree(rawNodes);
  return buildUiHierarchySnapshot(tree, undefined, { raw: false, interactiveOnly: true }).nodes;
}

/** Runs Android helper XML through the package-owned projection and publication boundary. */
export function parseUiHierarchy(
  xml: string,
  maxNodes: number | undefined,
  options: AndroidUiHierarchySnapshotOptions,
): ReturnType<typeof createAndroidSnapshotCapture> {
  const tree = parseUiHierarchyTree(androidUiHierarchyEntries(xml));
  const built = buildUiHierarchySnapshot(tree, maxNodes, options);
  const { sourceNodes: _sourceNodes, occlusionContext, ...snapshot } = built;
  return createAndroidSnapshotCapture(
    {
      ...snapshot,
      androidSnapshot: { backend: 'android-helper' },
      quality: { state: 'healthy', backend: 'android-helper' },
    },
    {
      clickability: buildAndroidSnapshotClickabilityEvidence(built),
      occlusionContext,
      screenReaderOrder: () => buildAndroidScreenReaderOrderEvidence(tree, built),
    },
  );
}

/**
 * Real device capture (checkout-form fixture app, Gboard open, status bar
 * visible) archived at `~/.agent-device-bench/replay-runs/android-ime/raw-ime2.json`
 * (#1251). This is the `--raw` tree: `--raw` keeps every structural wrapper
 * node (`status_bar_container`, `status_bar_contents`, ...), unlike a default
 * capture. Shared across the chrome-classification tests
 * (`core/__tests__/snapshot-chrome-android-statusbar.test.ts`) and the replay
 * divergence route test (`daemon/__tests__/replay-divergence/session-replay-divergence-chrome-filter.test.ts`)
 * so both exercise the exact same real screen through `walkNonRawAndroidFixture`.
 */
export const ANDROID_IME_CAPTURE_RAW_NODES: RawSnapshotNode[] = imeCapture;

/**
 * Real device capture (emulator-5556, Pixel 9 Pro XL API 37, deskclock in the
 * foreground, `adb shell cmd statusbar expand-settings`) archived at
 * `~/.agent-device-bench/wave3/validation/captures/legE-qsshade-raw-tree.json`
 * (wave-3 leg E). A FULLY expanded quick-settings shade: every node belongs to
 * `com.android.systemui` and the whole surface hangs off one `legacy_window_root`
 * — a SINGLE chrome run — with the status-bar icons (`clock`, `mobile_signal`,
 * `wifi_signal`) sitting inside that same window alongside the 23 hittable
 * `qs_tile_*` targets. That co-tenancy is what makes the run-level chrome rule
 * condemn the tiles, so the shape must come from a real capture rather than
 * hand-written ids. `--raw` keeps the structural wrappers a default capture drops.
 */
export const ANDROID_QS_SHADE_CAPTURE_RAW_NODES: RawSnapshotNode[] = qsShadeCapture;

/**
 * Real device capture (ReactNative_API_35B, Android 15 emulator, Settings > About emulated device >
 * Device name) taken with `snapshot --raw --json` and projected to the fields the walk reads. An
 * AppCompat AlertDialog: the title `com.android.settings:id/alertTitle` is passive text inside
 * `com.android.settings:id/parentPanel`, beside the edit field and the Cancel and OK buttons.
 */
export const ANDROID_DEVICE_NAME_DIALOG_RAW_NODES: RawSnapshotNode[] = deviceNameDialogCapture;
