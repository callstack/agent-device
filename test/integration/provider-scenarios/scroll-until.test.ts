import assert from 'node:assert/strict';
import { test } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import { createAndroidSettingsWorld } from './android-world.ts';
import { withProviderScenarioResource } from './harness.ts';

/**
 * `scroll --until <selector>` through the real daemon, provider admission, and capture path.
 *
 * The row climbs one screen per capture and arrives after the configured number of passes.
 * The loop's stop condition is observed rather than asserted. Keyed on captures
 * rather than on injected gestures because the Android gesture path runs through the persistent
 * helper, not an adb shell command the world can count.
 */
/** Two screens below the fold, climbing one screen per capture: visible on the third capture. */
const ARRIVAL_PASSES = 2;

function climbingRow(arrivalPasses = ARRIVAL_PASSES): () => number {
  let captures = 0;
  return () => {
    const top = Math.max(200, 200 + (arrivalPasses - captures) * 600);
    captures += 1;
    return top;
  };
}

function climbingHierarchy(targetTop: () => number): () => string {
  return () => {
    // Read the stateful position ONCE: calling it per bound advanced the row twice per capture and
    // produced an inverted rectangle on the first one.
    const top = targetTop();
    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<hierarchy rotation="0">',
      '  <node index="0" text="" resource-id="com.android.settings:id/main_content_scrollable_container" class="android.widget.ScrollView" package="com.android.settings" content-desc="" bounds="[0,0][390,600]" clickable="false" enabled="true">',
      `    <node index="0" text="Page ${top}" resource-id="android:id/title" class="android.widget.TextView" package="com.android.settings" content-desc="" bounds="[24,124][152,178]" clickable="true" enabled="true" focusable="true" focused="false" />`,
      `    <node index="1" text="Terms" resource-id="com.android.settings:id/terms" class="android.widget.TextView" package="com.android.settings" content-desc="" bounds="[24,${top}][374,${top + 54}]" clickable="true" enabled="true" focusable="true" focused="false" />`,
      '  </node>',
      '</hierarchy>',
    ].join('\n');
  };
}

test('Provider-backed integration scroll --until stops on the capture that brings the target on screen', async () => {
  await withProviderScenarioResource(
    async () => await createAndroidSettingsWorld({ snapshotXml: climbingHierarchy(climbingRow()) }),
    async (world) => {
      const client = world.daemon.client();
      await client.apps.open({ app: 'settings', ...world.selection });

      const result = await client.interactions.scroll({
        direction: 'down',
        until: 'text=Terms',
        ...world.selection,
      });

      assert.equal(result.until, 'text=Terms');
      assert.equal(result.direction, 'down');
      // An exact count is what proves repeated scrolling on valid geometry, rather than a lucky
      // first capture or a budget burned to the limit.
      assert.equal(result.passes, ARRIVAL_PASSES);
      assert.match(
        String(result.message),
        new RegExp(`Scrolled down ${ARRIVAL_PASSES} passes until text=Terms was visible`),
      );
    },
  );
});

test.each([
  { distance: 'the default swipe when the provider injects it', options: {}, pixels: 360 },
  { distance: 'the amount that was asked for', options: { amount: 0.5 }, pixels: 300 },
])(
  'Provider-backed integration Android scroll --until keeps $distance',
  async ({ options, pixels }) => {
    await withProviderScenarioResource(
      async () =>
        await createAndroidSettingsWorld({ snapshotXml: climbingHierarchy(climbingRow()) }),
      async (world) => {
        const client = world.daemon.client();
        await client.apps.open({ app: 'settings', ...world.selection });
        const result = await client.interactions.scroll({
          direction: 'down',
          until: 'text=Terms',
          ...options,
          ...world.selection,
        });
        assert.equal(result.pixels, pixels);
        assert.equal(result.passes, ARRIVAL_PASSES);
      },
    );
  },
);

test.each([
  { maxPasses: 14, arrivalPasses: 13 },
  { maxPasses: 1, arrivalPasses: 2 },
])(
  'Provider-backed integration scroll honors maxPasses $maxPasses',
  async ({ maxPasses, arrivalPasses }) => {
    await withProviderScenarioResource(
      async () =>
        await createAndroidSettingsWorld({
          snapshotXml: climbingHierarchy(climbingRow(arrivalPasses)),
        }),
      async (world) => {
        const client = world.daemon.client();
        await client.apps.open({ app: 'settings', ...world.selection });
        const search = () =>
          client.interactions.scroll({
            direction: 'down',
            until: 'text=Terms',
            maxPasses,
            ...world.selection,
          });
        if (maxPasses < arrivalPasses) {
          await assert.rejects(search, (error: unknown) => {
            assert.ok(error instanceof AppError);
            assert.equal(error.details?.reason, 'scroll_until_pass_limit');
            assert.equal(error.details?.passes, maxPasses);
            assert.match(String(error.message), /without text=Terms becoming visible/);
            return true;
          });
        } else {
          const result = await search();
          assert.equal(result.until, 'text=Terms');
          assert.equal(result.passes, arrivalPasses);
        }
      },
    );
  },
);

test('Provider-backed integration scroll --until reports unchanged content as no progress', async () => {
  await withProviderScenarioResource(
    async () =>
      await createAndroidSettingsWorld({
        // Nothing below the fold and nothing hidden: the content cannot move further.
        snapshotXml: climbingHierarchy(() => 200),
      }),
    async (world) => {
      const client = world.daemon.client();
      await client.apps.open({ app: 'settings', ...world.selection });

      await assert.rejects(
        () =>
          client.interactions.scroll({
            direction: 'down',
            until: 'text=NeverPresent',
            ...world.selection,
          }),
        (error: unknown) => {
          assert.ok(error instanceof AppError);
          assert.equal(error.details?.reason, 'scroll_until_no_progress');
          assert.equal(error.details?.passes, 3);
          assert.match(String(error.message), /moved nothing across 3 passes/);
          return true;
        },
      );
    },
  );
});

test('Provider-backed integration scroll rejects --until on the edge directions', async () => {
  await withProviderScenarioResource(
    async () => await createAndroidSettingsWorld({ snapshotXml: climbingHierarchy(() => 200) }),
    async (world) => {
      const client = world.daemon.client();
      await client.apps.open({ app: 'settings', ...world.selection });

      await assert.rejects(
        () =>
          client.interactions.scroll({
            direction: 'bottom',
            until: 'text=Terms',
            ...world.selection,
          }),
        /cannot take --until/,
      );
    },
  );
});

/** Counts helper captures so a test can read how many the next command spent. */
function countingHierarchy(targetTop: () => number): {
  snapshotXml: () => string;
  takeCaptures: () => number;
} {
  const hierarchy = climbingHierarchy(targetTop);
  let captures = 0;
  return {
    snapshotXml: () => {
      captures += 1;
      return hierarchy();
    },
    takeCaptures: () => {
      const spent = captures;
      captures = 0;
      return spent;
    },
  };
}

test('Provider-backed integration scroll --until on a visible target leaves the next snapshot one capture', async () => {
  const counter = countingHierarchy(() => 200);
  await withProviderScenarioResource(
    async () => await createAndroidSettingsWorld({ snapshotXml: counter.snapshotXml }),
    async (world) => {
      const client = world.daemon.client();
      await client.apps.open({ app: 'settings', ...world.selection });

      const result = await client.interactions.scroll({
        direction: 'down',
        until: 'text=Terms',
        ...world.selection,
      });
      assert.equal(result.passes, 0);

      counter.takeCaptures();
      const snapshot = await client.capture.snapshot({ ...world.selection });
      assert.ok(snapshot.nodes.some((node) => node.label === 'Terms'));
      // No gesture went out, so nothing owes a quiet window: one plain capture.
      assert.equal(counter.takeCaptures(), 1);
    },
  );
});

test('Provider-backed integration scroll --until that moved stabilizes the next snapshot', async () => {
  const counter = countingHierarchy(climbingRow());
  await withProviderScenarioResource(
    async () => await createAndroidSettingsWorld({ snapshotXml: counter.snapshotXml }),
    async (world) => {
      const client = world.daemon.client();
      await client.apps.open({ app: 'settings', ...world.selection });

      const result = await client.interactions.scroll({
        direction: 'down',
        until: 'text=Terms',
        ...world.selection,
      });
      assert.equal(result.passes, ARRIVAL_PASSES);

      counter.takeCaptures();
      await client.capture.snapshot({ ...world.selection });
      // The scroll moved, so the next capture waits for two matching reads.
      assert.equal(counter.takeCaptures(), 2);
    },
  );
});

test('Provider-backed integration scroll --until on a visible target keeps an earlier scroll stabilization', async () => {
  const counter = countingHierarchy(() => 200);
  await withProviderScenarioResource(
    async () => await createAndroidSettingsWorld({ snapshotXml: counter.snapshotXml }),
    async (world) => {
      const client = world.daemon.client();
      await client.apps.open({ app: 'settings', ...world.selection });
      await client.interactions.scroll({ direction: 'down', ...world.selection });
      counter.takeCaptures();

      const result = await client.interactions.scroll({
        direction: 'down',
        until: 'text=Terms',
        ...world.selection,
      });
      assert.equal(result.passes, 0);
      counter.takeCaptures();
      await client.capture.snapshot({ ...world.selection });
      // The plain scroll's stabilization is still owed after the zero-pass scroll.
      assert.equal(counter.takeCaptures(), 2);
    },
  );
});
