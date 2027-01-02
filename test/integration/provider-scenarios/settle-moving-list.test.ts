import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createCommandSurfaceAgentDevice } from '@agent-device/command-runtime';
import { createAndroidSettingsWorld } from './android-world.ts';
import { withProviderScenarioResource } from './harness.ts';
import { PARALLEL_PROVIDER_SCENARIO_TIMEOUT_MS } from './test-timeouts.ts';

// #6261 follow-up: an Android `scroll --settle` whose list keeps moving under the loop. The real
// daemon route and the real settle engine run here; the loop's pacing is a virtual clock injected
// into the command runtime (the android-find scenario injects one the same way), so no wait costs
// real time.

/**
 * The feed at one scroll position: rows sit at the frame's offset and the last row still loads.
 * The settings world's scrollable container keeps the scroll dispatching as `scroll-until` does.
 */
function feedXml(rowOffsetY: number, lastRowText = 'Loading more'): string {
  const rows = ['Standup notes', 'Q3 planning', 'Onboarding checklist', lastRowText];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<hierarchy rotation="0">',
    '  <node index="0" text="" resource-id="com.android.settings:id/main_content_scrollable_container" class="android.widget.ScrollView" package="com.android.settings" content-desc="" bounds="[0,0][390,600]" clickable="false" enabled="true">',
    ...rows.map((text, row) => {
      const top = rowOffsetY + row * 150;
      return `    <node index="${row + 1}" text="${text}" resource-id="com.android.settings:id/feed_row" class="android.widget.TextView" package="com.android.settings" content-desc="" bounds="[24,${top}][366,${top + 120}]" clickable="true" enabled="true" focusable="true" focused="false" />`;
    }),
    '  </node>',
    '</hierarchy>',
  ].join('\n');
}

/** The loop's clock: it moves only when the loop sleeps, so no case waits real time. */
function settleListClock() {
  let elapsedMs = 0;
  return {
    now: () => elapsedMs,
    sleep: async (ms: number) => {
      elapsedMs += Math.max(ms, 0);
    },
  };
}

test(
  'an Android scroll whose list moves and then rests settles once, on the resting position, after one quiet window',
  { timeout: PARALLEL_PROVIDER_SCENARIO_TIMEOUT_MS },
  async () => {
    const clock = settleListClock();
    // One frame per position: the list coasts through three offsets, then rests, where the feed's
    // last row also lands. The last frame repeats for every later capture.
    const frames = [
      feedXml(600),
      feedXml(450),
      feedXml(300),
      feedXml(150),
      feedXml(0, 'Retro notes'),
    ];
    let captureCalls = 0;
    await withProviderScenarioResource(
      async () =>
        await createAndroidSettingsWorld({
          snapshotXml: () => {
            const frame = frames[Math.min(captureCalls, frames.length - 1)]!;
            captureCalls += 1;
            return frame;
          },
          createCommandSurface: async (config) =>
            await createCommandSurfaceAgentDevice({ ...config, clock }),
        }),
      async (world) => {
        const client = world.daemon.client();
        await client.apps.open({ app: 'settings', ...world.selection });
        // The pre-action feed is the settled diff's baseline.
        await client.capture.snapshot({ ...world.selection });

        const scroll = await client.interactions.scroll({
          direction: 'down',
          settle: true,
          ...world.selection,
        });
        const settle = scroll.settle;
        assert.ok(settle, 'scroll --settle must return a settle observation');
        // The request asked the default window and the loop held it.
        assert.equal(settle.quietMs, 500);

        // Polls 1-4 still differ — three moving frames and the first resting one — so no earlier
        // poll could settle. The verdict waits out the whole default window after the last move at
        // 900ms: polls land at 0/300/600/900, the 1200ms poll is 300ms in, and the wake 2ms past
        // the deadline decides.
        assert.equal(settle.settled, true);
        assert.equal(settle.captures, 6);
        assert.ok(settle.waitedMs >= 1_400, `verdict came early: ${settle.waitedMs}ms`);

        // The reported final state is the resting position: the settled diff carries the row only
        // the resting frame has, and its ref issues against the stored resting tree.
        const added = settle.diff?.lines.find((line) => line.kind === 'added');
        assert.match(added?.text ?? '', /Retro notes/);
        assert.ok(added?.ref, 'the added line must carry a ref');
        assert.equal(typeof settle.refsGeneration, 'number');

        // One wait only: #6261 let this quiet window replace the owed post-gesture stabilization,
        // so the request's whole capture bill is the baseline read plus the settle loop's own —
        // a folded-in stabilization wait would have spent more captures.
        assert.equal(captureCalls, settle.captures + 1);
      },
    );
  },
);
