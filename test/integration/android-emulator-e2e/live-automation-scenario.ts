import assert from 'node:assert/strict';
import path from 'node:path';

import { PUBLIC_COMMANDS } from '@agent-device/command-registry/catalog';
import type { LiveScenario } from '../live-device-e2e/runtime.ts';
import {
  assertElementText,
  assertFilesDiffer,
  assertJsonContains,
  assertPersistentAndroidHelper,
  assertWaitSelector,
  assertWaitText,
  capturePng,
  requireAndroidResourceId,
  scrollToVisibleSelector,
} from './live-assertions.ts';
import {
  type AndroidLiveHarness,
  type LiveContext,
  runStep,
  verifyBehavior,
  verifyCommand,
  captureDiagnosticSnapshot,
} from './live-harness.ts';
import { assertHumanSnapshotCompaction } from './live-snapshot-compaction.ts';
import { waitForSnapshotDiffLines } from './live-snapshot-transition.ts';
import {
  waitForForegroundLeaves,
  waitForStillSurface,
  waitForSurfaceChange,
} from './live-surface-transition.ts';

const C = PUBLIC_COMMANDS;

/**
 * The harness-bound steps one scenario runs through. The smoke scenario uses the live harness's
 * steps; a harness-level regression constructs its own harness (with a scripted `runCli`) and
 * passes its steps here, so the scenario runs through the harness entry instead of a direct call.
 */
export type AutomationScenarioSteps = {
  assertElementText: typeof assertElementText;
  assertWaitSelector: typeof assertWaitSelector;
  assertWaitText: typeof assertWaitText;
  capturePng: typeof capturePng;
  runStep: AndroidLiveHarness['runStep'];
  verifyBehavior: AndroidLiveHarness['verifyBehavior'];
  verifyCommand: AndroidLiveHarness['verifyCommand'];
};

const automationScenarioSteps: AutomationScenarioSteps = {
  assertElementText,
  assertWaitSelector,
  assertWaitText,
  capturePng,
  runStep,
  verifyBehavior,
  verifyCommand,
};

/**
 * Scenario entry for the Home/Recents restoration lane. `smoke:automation-system` embeds this
 * lane inline; harness-level regressions register the returned scenario with
 * `createAndroidLiveHarness(...).runScenario` so the lane runs through the harness entry.
 */
export function createHomeAndRecentsRestorationScenario(
  steps: AutomationScenarioSteps = automationScenarioSteps,
): LiveScenario<LiveContext> {
  return {
    id: 'smoke:home-recents-restoration',
    run: (context) => assertHomeAndRecentsRestoration(context, steps),
  };
}

export async function assertAutomationSystem(
  context: LiveContext,
  steps: AutomationScenarioSteps = automationScenarioSteps,
): Promise<void> {
  const {
    assertElementText,
    assertWaitSelector,
    assertWaitText,
    capturePng,
    runStep,
    verifyBehavior,
    verifyCommand,
  } = steps;
  await assertElementText(context, 'id="automation-event-name"', 'cold.start');
  await assertElementText(
    context,
    'id="automation-event-payload"',
    '{"source":"android-deep-link"}',
  );
  verifyCommand(context, C.open, 'cold Android deep link renders decoded fixture event payload');
  verifyBehavior(
    context,
    'cold-start-deep-link-navigation',
    'cold deep link rendered exact event and payload before normal navigation resumed',
  );

  await runStep(context, 'continue from cold deep link to fixture catalog', [
    'click',
    'id="automation-continue-catalog"',
  ]);
  // Text waits match substrings of the screen being left ("Continue to catalog", the Settings tab,
  // "Open automation lab"), so each navigation waits for the destination's own title instead.
  await assertWaitSelector(context, 'id="catalog-title"');
  const catalogSnapshot = await captureDiagnosticSnapshot(
    context,
    'catalog',
    'capture Android catalog navigation',
  );
  assertPersistentAndroidHelper(catalogSnapshot, { reused: true });
  const settingsTab = (
    catalogSnapshot.json?.data?.nodes as { label?: unknown; ref?: unknown }[] | undefined
  )?.find((node) => typeof node.label === 'string' && node.label.startsWith('Settings'));
  const settingsRef = settingsTab?.ref;
  assert.ok(typeof settingsRef === 'string', JSON.stringify(catalogSnapshot.json));
  await runStep(context, 'open Settings tab', ['click', `@${settingsRef}`]);
  await assertWaitSelector(context, 'id="settings-title"');
  await runStep(context, 'open automation lab', ['click', 'id="open-automation-lab"']);
  await assertWaitSelector(context, 'id="automation-title"');

  await assertHumanSnapshotCompaction(context);
  await runStep(context, 'return to automation lab after snapshot compaction check', [
    'click',
    'id="open-automation-lab"',
  ]);
  await assertWaitSelector(context, 'id="automation-title"');

  const snapshot = await runStep(context, 'capture Android automation tree', ['snapshot', '-i']);
  const eventName = requireAndroidResourceId(snapshot, 'automation-event-name');
  assert.match(eventName.identifier, /(^|:id\/)automation-event-name$/, eventName.identifier);
  verifyCommand(
    context,
    C.snapshot,
    `interactive tree exposes Android resource-id ${eventName.identifier}`,
  );
  verifyBehavior(
    context,
    'android-resource-id-selectors',
    `observed ${eventName.identifier} before id selector-driven fixture actions`,
  );

  const heading = await runStep(context, 'read Android automation heading', [
    'get',
    'text',
    'text="Automation lab"',
  ]);
  assertJsonContains(heading, 'Automation lab', 'get text should return automation heading');
  verifyCommand(context, C.get, 'get returns exact automation heading text');

  const appState = await runStep(context, 'read Android fixture foreground app state', [
    'appstate',
  ]);
  assert.equal(appState.json?.data?.package, context.appId, JSON.stringify(appState.json));
  verifyCommand(
    context,
    C.appState,
    'Android foreground package names the fixture before system UI',
  );

  const visible = await runStep(context, 'assert automation title visible', [
    'is',
    'visible',
    'id="automation-title"',
  ]);
  assert.equal(visible.json?.data?.pass, true, JSON.stringify(visible.json));
  verifyCommand(context, C.is, 'visible predicate passes for automation resource-id');

  const found = await runStep(context, 'find automation heading', [
    'find',
    'text',
    'Automation lab',
    'exists',
  ]);
  assert.equal(found.json?.data?.found, true, JSON.stringify(found.json));
  verifyCommand(context, C.find, 'find observes the automation landmark');

  await runStep(context, 'open Android fixture modal', ['click', 'id="automation-open-sheet"']);
  await assertWaitSelector(context, 'id="automation-sheet-presented"');
  // Android runs onShow when the dialog window is added, before its slide ends.
  await waitForStillSurface(
    context,
    path.join(context.artifactDir, 'automation-sheet.png'),
    'capture Android fixture modal at rest',
    'Android fixture modal never stopped moving',
    { capturePng },
  );
  await runStep(context, 'close Android fixture modal', ['click', 'id="automation-close-sheet"']);
  await assertWaitText(context, 'Automation lab');
  const absentModal = await runStep(context, 'assert closed Android modal is absent', [
    'is',
    'absent',
    'id="automation-close-sheet"',
  ]);
  assert.equal(absentModal.json?.data?.pass, true, JSON.stringify(absentModal.json));
  verifyCommand(context, C.is, 'strict absence observes the unmounted Android modal control');
  verifyCommand(context, C.click, 'resource-id selectors open and close fixture modal');

  await assertOrientationFixtureState(context, 'landscape-left', 'landscape');
  await assertOrientationFixtureState(context, 'portrait', 'portrait');
  verifyCommand(
    context,
    C.orientation,
    'fixture window state observed landscape then portrait Android rotation',
  );
  verifyBehavior(
    context,
    'orientation-fixture-state',
    'fixture automation-window value changed to landscape and back to portrait',
  );

  await runStep(context, 'restore automation route top after rotation', ['scroll', 'top']);
  await scrollToVisibleSelector(context, 'id="automation-press"');
  await runStep(context, 'press semantic canary', ['press', 'id="automation-press"']);
  await scrollToVisibleSelector(context, 'id="automation-last-input"');
  await assertWaitText(context, 'Last input: press');
  verifyCommand(context, C.press, 'semantic press updates durable fixture input state');

  await scrollToVisibleSelector(context, 'id="automation-longpress"');
  await runStep(context, 'long press semantic canary', [
    'longpress',
    'id="automation-longpress"',
    '800',
  ]);
  await scrollToVisibleSelector(context, 'id="automation-longpress-count"');
  await assertWaitText(context, 'Long presses: 1');
  verifyCommand(context, C.longPress, '800ms hold increments durable fixture long-press counter');

  await scrollToVisibleSelector(context, 'id="automation-open-alert"');
  await runStep(context, 'open Android native alert', ['click', 'id="automation-open-alert"']);
  await assertWaitText(context, 'Automation confirmation');
  const alertSnapshot = await runStep(context, 'capture native alert through persistent helper', [
    'snapshot',
    '-i',
  ]);
  assertPersistentAndroidHelper(alertSnapshot);
  assertJsonContains(
    alertSnapshot,
    'Automation confirmation',
    'persistent helper snapshot should expose fixture dialog',
  );
  const reusedAlertSnapshot = await runStep(context, 'reuse persistent helper on native alert', [
    'snapshot',
    '-i',
  ]);
  assertPersistentAndroidHelper(reusedAlertSnapshot, { reused: true });
  assertJsonContains(
    reusedAlertSnapshot,
    'Automation confirmation',
    'reused persistent helper snapshot should retain the fixture dialog',
  );
  const alert = await runStep(context, 'inspect Android native alert', ['alert', 'get']);
  assertJsonContains(alert, 'Automation confirmation', 'alert get should expose fixture dialog');
  await runStep(context, 'dismiss Android native alert', ['alert', 'dismiss']);
  await scrollToVisibleSelector(context, 'id="automation-alert-result"');
  // The dismissal is confirmed, but the fixture's re-render after the button callback is the
  // app's own timing: wait for the outcome, then pin it to the canary element.
  await assertWaitText(context, 'Alert result: cancelled');
  await assertElementText(context, 'id="automation-alert-result"', 'Alert result: cancelled');
  await runStep(context, 'reopen Android native alert', ['click', 'id="automation-open-alert"']);
  await runStep(context, 'accept Android native alert', ['alert', 'accept']);
  await assertWaitText(context, 'Alert result: accepted');
  await assertElementText(context, 'id="automation-alert-result"', 'Alert result: accepted');
  verifyCommand(context, C.alert, 'alert wait/get/dismiss/accept produce fixture-visible results');

  await assertHomeAndRecentsRestoration(context, steps);
  await scrollToVisibleSelector(context, 'id="automation-open-alert"');
  await runStep(context, 'establish automation diff baseline', ['snapshot', '-i']);
  await runStep(context, 'return from automation route with Back', ['back']);
  // Back is confirmed before Settings has rendered, so one diff can still show this route.
  await waitForSnapshotDiffLines(context, runStep, 'observe automation-to-settings diff', [
    { kind: 'removed', text: 'Open automation alert' },
    { kind: 'added', text: 'Open automation lab' },
  ]);
  await assertWaitSelector(context, 'id="settings-title"');
  verifyCommand(context, C.diff, 'snapshot diff reports the Automation-to-Settings transition');
  verifyCommand(context, C.back, 'Android Back returns from automation route to Settings');
  verifyBehavior(
    context,
    'safe-back-navigation',
    'Back returned from the automation route to the fixture Settings tab without opening system navigation',
  );
}

async function assertOrientationFixtureState(
  context: LiveContext,
  orientation: 'landscape-left' | 'portrait',
  expectedWindow: 'landscape' | 'portrait',
): Promise<void> {
  await runStep(context, `set Android ${orientation} orientation`, ['orientation', orientation]);
  await assertWaitText(context, expectedWindow);
  await assertElementText(context, 'id="automation-window"', expectedWindow);
}

async function assertHomeAndRecentsRestoration(
  context: LiveContext,
  steps: AutomationScenarioSteps,
): Promise<void> {
  const { assertWaitSelector, capturePng, runStep, verifyBehavior, verifyCommand } = steps;
  const foreground = path.join(context.artifactDir, 'foreground.png');
  await capturePng(context, 'capture Android fixture foreground', foreground);
  await runStep(context, 'send Android fixture Home', ['home']);
  // Home injects one keyevent and answers before WindowManager resumes the launcher, so the first
  // appstate read can still name the fixture. The foreground must leave it before pixels are read.
  await waitForForegroundLeaves(
    context,
    runStep,
    context.appId,
    'read Android Home foreground state',
    'Android Home never moved the foreground off the fixture package',
  );
  const home = path.join(context.artifactDir, 'home.png');
  // Home is dispatched before the launcher has drawn, so one capture can still show the fixture.
  await waitForSurfaceChange(
    context,
    foreground,
    home,
    'capture Android Home surface',
    'Android Home never replaced the fixture pixels',
    { capturePng },
  );
  assertFilesDiffer(foreground, home, 'Android Home should replace fixture pixels');
  verifyCommand(context, C.home, 'Home changes Android foreground package and system pixels');

  await runStep(context, 'open Android Recents', ['app-switcher']);
  const recents = path.join(context.artifactDir, 'recents.png');
  // The Recents transition can still be animating when the switcher is dispatched.
  await waitForSurfaceChange(
    context,
    home,
    recents,
    'capture Android Recents surface',
    'Android Recents never differed from the Home pixels',
    { capturePng },
  );
  assertFilesDiffer(home, recents, 'Android Recents should differ from Home pixels');
  verifyCommand(context, C.appSwitcher, 'Recents pixels differ from Home system surface');

  await runStep(context, 'restore fixture after Android system UI', ['open', context.appId]);
  await runStep(context, 'restore automation route top after Android system UI', ['scroll', 'top']);
  await assertWaitSelector(context, 'id="automation-open-sheet"');
  const restored = await runStep(context, 'verify restored Android fixture foreground state', [
    'appstate',
  ]);
  assert.equal(restored.json?.data?.package, context.appId, JSON.stringify(restored.json));
  verifyBehavior(
    context,
    'home-recents-restoration',
    'Android foreground package and distinct Home/Recents screenshots prove restoration path',
  );
}
