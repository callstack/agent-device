import { createTestHostEnvironment } from '@agent-device/test-kit';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { TestContext } from 'node:test';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import type { AgentDeviceDaemonTransport } from '@agent-device/contracts/client';
import { PUBLIC_COMMANDS } from '@agent-device/command-registry/catalog';
import { sendToRecordedDaemon } from '../../../scripts/lib/recorded-daemon.ts';
import { assertPngFile } from '../provider-scenarios/assertions.ts';
import {
  assertElementText,
  assertFilesDiffer,
  assertJsonContains,
  assertMp4File,
  assertWaitSelector,
  assertWaitText,
  capturePng,
  requireNodeRect,
} from './live-assertions.ts';
import { assertAutomationInput, assertColdDeepLinkNavigation } from './live-automation-scenario.ts';
import { assertDeviceLifecycle } from './live-device-lifecycle.ts';
import { assertRegularVisibleDepthFrontier } from './live-snapshot-depth-frontier.ts';
import { assertWebViewRemoteContent } from './live-webview-remote-content.ts';
import {
  assertLifecycleAndSystem,
  assertObservabilityAndArtifacts,
} from './live-full-scenarios.ts';
import { assertFixtureReplays } from './live-replay-scenarios.ts';
import {
  assertCoverageComplete,
  cleanupSession,
  createContext,
  type LiveContext,
  runScenario,
  runStep,
  sessionExists,
  verifyBehavior,
  verifyCommand,
  writeCoverageReport,
} from './live-harness.ts';
import { mergeEvidence } from './live-coverage-report.ts';
import { bindIosSimulatorScenarios, smokeShards } from './scenarios.ts';
import {
  assertSnapshotBackendConformance,
  createSnapshotBackendConformanceTransport,
  SNAPSHOT_BACKEND_CONFORMANCE_TARGETS,
  loadSnapshotBackendConformanceFixture,
  snapshotBackendEvidence,
} from './snapshot-backend-conformance.ts';

const C = PUBLIC_COMMANDS;
const DEFAULT_RUNNER_PREPARE_TIMEOUT_MS = 420_000;

type AgentDeviceSdk = typeof import('../../../src/sdk/index.ts');

const sendToDaemonTransport: AgentDeviceDaemonTransport = async (request, context) => {
  if (request.session === undefined) {
    throw new Error('Snapshot conformance transport requires an explicit session.');
  }
  const stateDir = request.flags?.stateDir;
  assert.ok(typeof stateDir === 'string', 'backend conformance requires the smoke state directory');
  return await sendToRecordedDaemon(
    { ...request, session: request.session },
    { host: createTestHostEnvironment(), stateDir, timeoutMs: 90_000, signal: context?.signal },
  );
};

async function loadBuiltAgentDeviceClient() {
  // Exercise the same built SDK and CLI revision; the injected transport owns no daemon lifecycle.
  const builtSdk = (await import(
    pathToFileURL(path.resolve('dist/src/index.js')).href
  )) as AgentDeviceSdk;
  return builtSdk.createAgentDeviceClient;
}

const LIVE_SCENARIOS = bindIosSimulatorScenarios<LiveContext>({
  automationInput: assertAutomationInput,
  captureClose: async (context) => {
    await assertCapture(context);
    await assertClose(context);
  },
  deviceLifecycle: assertDeviceLifecycle,
  deepLinkNavigation: assertColdDeepLinkNavigation,
  fixtureReplays: assertFixtureReplays,
  formInput: assertFormInput,
  inventoryInstall: assertInventoryAndInstall,
  lifecycleSystem: assertLifecycleAndSystem,
  observabilityArtifacts: assertObservabilityAndArtifacts,
  snapshotDepthFrontier: assertRegularVisibleDepthFrontier,
  webviewRemoteContent: assertWebViewRemoteContent,
});

export async function runIosSimulatorE2E(testContext?: TestContext): Promise<void> {
  const context = createContext();
  const udids = process.env.IOS_SLIM_UDIDS?.split(',') ?? [];
  assert.equal(udids.length, Number(process.env.IOS_SLIM_WORKERS ?? 0));
  if (!udids.length) return runDevice(context, LIVE_SCENARIOS, true, testContext);
  assert.equal(context.tier, 'smoke');
  assert.ok(testContext);
  assert.ok(udids.every(Boolean));
  assert.equal(new Set([context.udid, ...udids]).size, udids.length + 1);
  const shards = smokeShards(LIVE_SCENARIOS, udids.length);
  const devices = [context, ...udids.map((udid, index) => createContext({ index, udid }))];
  await Promise.all(
    devices.map((device, index) =>
      testContext.test(device.udid, async (child) => {
        const shard = shards[index]!;
        device.shard = shard;
        await runDevice(
          device,
          shard,
          shard.some((scenario) => scenario.id === 'smoke:automation-input'),
          child,
        );
      }),
    ),
  );
  const aggregate = {
    ...context,
    shard: undefined,
    startedAtMs: Math.min(...devices.map((device) => device.startedAtMs)),
    endedAtMs: Date.now(),
    artifactDir: path.join(context.artifactDir, 'aggregate'),
    completedScenarios: devices.flatMap((device) => device.completedScenarios),
    timings: devices.flatMap((device) => device.timings),
    commandEvidence: mergeEvidence(devices.map((device) => device.commandEvidence)),
    behaviorEvidence: mergeEvidence(devices.map((device) => device.behaviorEvidence)),
  };
  fs.mkdirSync(aggregate.artifactDir);
  writeCoverageReport(aggregate);
  assertCoverageComplete(aggregate);
}

async function runDevice(
  context: LiveContext,
  scenarios: typeof LIVE_SCENARIOS,
  verifyCapture: boolean,
  testContext?: TestContext,
): Promise<void> {
  context.startedAtMs = Date.now();
  let primaryError: unknown;
  try {
    await prepareRunner(context);
    await executeLiveScenarios(context, scenarios, verifyCapture, testContext);
  } catch (error) {
    primaryError = error;
  }
  const cleanupError = await finalizeLiveRun(context);
  throwLiveRunErrors(primaryError, cleanupError);
}

/** A runner start must not spend the first runner-backed command's 90 s request timeout. */
async function prepareRunner(context: LiveContext): Promise<void> {
  const timeoutMs = Number(
    process.env.AGENT_DEVICE_IOS_PREPARE_TIMEOUT_MS ?? DEFAULT_RUNNER_PREPARE_TIMEOUT_MS,
  );
  await runStep(
    context,
    'prepare iOS runner',
    [
      'prepare',
      'ios-runner',
      '--platform',
      'ios',
      '--udid',
      context.udid,
      '--state-dir',
      context.stateDir,
      '--timeout',
      String(timeoutMs),
      '--json',
    ],
    { commonFlags: false, timeoutMs: timeoutMs + 30_000 },
  );
}

async function executeLiveScenarios(
  context: LiveContext,
  scenarios: typeof LIVE_SCENARIOS,
  verifyCapture: boolean,
  testContext?: TestContext,
): Promise<void> {
  let assertionCaptureVerified = false;
  const sessionPrefix = context.session;
  for (const scenario of scenarios.filter((candidate) => candidate.tier === 'smoke')) {
    const run = async () => {
      await runScenario(context, {
        ...scenario,
        run: async () => {
          if (await sessionExists(context)) {
            await runStep(context, 'release preceding scenario session', ['close']);
          }
          context.session = `${sessionPrefix}-${scenario.id.replace(':', '-')}`;
          if (scenario.setup === 'fixture-home') {
            const opened = await runStep(context, `reset fixture for ${scenario.id}`, [
              'open',
              context.appId,
              '--relaunch',
            ]);
            context.runnerLogPath = opened.json?.data?.runnerLogPath;
            await assertWaitSelector(context, 'id="home-title" visible=true');
            await assertWaitSelector(context, 'label="Form" visible=true');
          }
          await scenario.run(context);
        },
      });
    };
    if (testContext) await testContext.test(scenario.id, run);
    else await run();
    if (
      verifyCapture &&
      !assertionCaptureVerified &&
      context.sessionOpen &&
      context.completedScenarios.includes(scenario.id)
    ) {
      await assertLiveAssertionCapture(context);
      assertionCaptureVerified = true;
    }
  }
  if (verifyCapture)
    assert.ok(assertionCaptureVerified, 'iOS smoke did not open a session for assertion capture');
  if (context.tier === 'full') {
    await runStep(context, 'reopen fixture for full tier', ['open', context.appId, '--relaunch']);
    for (const scenario of LIVE_SCENARIOS.filter((candidate) => candidate.tier === 'full')) {
      await runScenario(context, scenario);
    }
  }
  assertCoverageComplete(context);
}

async function assertLiveAssertionCapture(context: LiveContext): Promise<void> {
  const startedAt = Date.now();
  const stem = `failed-step-${context.stepHistory.length}`;
  const failure = new assert.AssertionError({ message: 'deliberate live assertion capture' });
  await assert.rejects(
    runScenario(context, {
      id: 'smoke:failure-evidence-canary',
      run: async () => {
        throw failure;
      },
    }),
    (error: unknown) => error === failure,
  );

  const screenshotPath = path.join(context.artifactDir, `${stem}.png`);
  const snapshotPath = path.join(context.artifactDir, `${stem}-snapshot.json`);
  const reportPath = path.join(context.artifactDir, 'failed-step.txt');
  assertPngFile(screenshotPath);
  const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as { success?: unknown };
  assert.equal(snapshot.success, true);
  const report = fs.readFileSync(reportPath, 'utf8');
  assert.match(report, /deliberate live assertion capture/);
  assert.ok(report.includes(screenshotPath));
  assert.ok(report.includes(snapshotPath));
  console.log(`iOS live assertion capture: ${Date.now() - startedAt}ms; ${context.artifactDir}`);
}

async function finalizeLiveRun(context: LiveContext): Promise<unknown> {
  let cleanupError = await finalizeSessionCleanup(context, sessionExists, cleanupSession);
  try {
    await stopDaemon(context);
  } catch (error) {
    cleanupError = combineErrors(cleanupError, error, 'cleanup and daemon stop failed');
  }
  context.endedAtMs = Date.now();
  try {
    writeCoverageReport(context);
  } catch (error) {
    cleanupError = combineErrors(cleanupError, error, 'cleanup and coverage reporting failed');
  }
  return cleanupError;
}

/** The daemon holds this run's TMPDIR and claims directory, which the test wrapper deletes. */
async function stopDaemon(context: LiveContext): Promise<void> {
  await runStep(
    context,
    'stop daemon',
    ['daemon', 'stop', '--state-dir', context.stateDir, '--json'],
    {
      commonFlags: false,
    },
  );
}

/**
 * Decides whether session-scoped cleanup runs: full:device-lifecycle reboots the
 * simulator and the session lease does not survive that in every environment, so this
 * re-checks session existence (the daemon's session list is authoritative at finalize
 * time) instead of trusting `sessionOpen` accumulated during the run, and only invokes
 * cleanup when a session remains. Exported so the decision is unit-testable without
 * spawning the CLI (see test/integration/ios-simulator-e2e-cleanup.test.ts).
 */
export async function finalizeSessionCleanup(
  context: LiveContext,
  runSessionExists: (context: LiveContext) => Promise<boolean>,
  runCleanupSession: (context: LiveContext) => Promise<void>,
): Promise<unknown> {
  let cleanupError: unknown;
  try {
    context.sessionOpen = await runSessionExists(context);
  } catch (error) {
    cleanupError = error;
  }
  if (context.sessionOpen) {
    try {
      await runCleanupSession(context);
    } catch (error) {
      cleanupError = combineErrors(cleanupError, error, 'session inspection and cleanup failed');
    }
  }
  return cleanupError;
}

function throwLiveRunErrors(primaryError: unknown, cleanupError: unknown): void {
  if (primaryError !== undefined && cleanupError !== undefined) {
    throw new AggregateError(
      [primaryError, cleanupError],
      'iOS simulator E2E failed and cleanup also failed',
    );
  }
  if (primaryError !== undefined) throw primaryError;
  if (cleanupError !== undefined) throw cleanupError;
}

function combineErrors(existing: unknown, next: unknown, message: string): unknown {
  return existing === undefined ? next : new AggregateError([existing, next], message);
}

async function assertInventoryAndInstall(context: LiveContext): Promise<void> {
  const devices = await runStep(context, 'list iOS devices', ['devices']);
  assertJsonContains(devices, context.udid, 'device inventory should include selected UDID');
  verifyCommand(context, C.devices, 'selected simulator UDID appears in the typed inventory');

  const capabilities = await runStep(context, 'read simulator capabilities', ['capabilities']);
  for (const command of ['click', 'fill', 'gesture', 'snapshot']) {
    assertJsonContains(capabilities, command, `capabilities should include ${command}`);
  }
  verifyCommand(context, C.capabilities, 'typed capability response includes fixture commands');

  await runStep(context, 'install cached fixture through public CLI', ['install', context.appPath]);
  const apps = await runStep(context, 'list installed user apps', ['apps']);
  assertJsonContains(apps, context.appId, 'app inventory should include fixture bundle id');
  verifyCommand(context, C.install, 'fixture installed through the public CLI and appears in apps');
  verifyCommand(context, C.apps, 'installed fixture bundle appears in app inventory');

  const doctor = await runStep(context, 'doctor fixture discovery', [
    'doctor',
    '--app',
    context.appId,
  ]);
  assertJsonContains(doctor, context.appId, 'doctor should discover fixture app');
  verifyCommand(context, C.doctor, 'doctor discovers the installed fixture bundle');
}

async function assertFormInput(context: LiveContext): Promise<void> {
  await runStep(context, 'open form tab', ['click', 'label="Form"']);
  await assertWaitText(context, 'Checkout form');

  await runStep(context, 'establish diff baseline', ['snapshot', '-i']);
  await runStep(context, 'fill full name', ['fill', 'id="field-name"', 'Ada Lovelace']);
  const diff = await runStep(context, 'observe filled-name diff', ['diff', 'snapshot', '-i']);
  const additions = Number(diff.json?.data?.summary?.additions ?? 0);
  const removals = Number(diff.json?.data?.summary?.removals ?? 0);
  assert.ok(
    additions + removals > 0,
    `expected non-empty snapshot diff: ${JSON.stringify(diff.json)}`,
  );
  verifyCommand(context, C.diff, 'snapshot diff reports a non-empty form mutation');
  const name = await runStep(context, 'read filled full name', ['get', 'attrs', 'id="field-name"']);
  assertJsonContains(name, 'Ada Lovelace', 'filled name should be observable');
  // The field now holds text, so this fill clears it first: a controlled React Native input whose
  // clear must leave nothing for the typing to append to.
  await runStep(context, 'replace prefilled full name', [
    'fill',
    'id="field-name"',
    'Ada Lovelace',
  ]);
  await assertElementText(context, 'id="field-name"', 'Ada Lovelace');
  verifyCommand(
    context,
    C.fill,
    'replacement name text is read back from the fixture field, and a refill replaces it exactly',
  );

  const editable = await runStep(context, 'assert email is editable', [
    'is',
    'editable',
    'id="field-email"',
  ]);
  assert.equal(editable.json?.data?.pass, true, JSON.stringify(editable.json));

  await runStep(context, 'seed email field', ['fill', 'id="field-email"', 'ada@example']);
  // Pins the exact point a truncated field value first appears, rather than inferring it from
  // the final read. If this fails, `fill` itself lost the seed — the submit/refocus/type steps
  // below never ran on the wrong content in the first place.
  const seededEmail = await runStep(context, 'read seeded email before submit', [
    'get',
    'attrs',
    'id="field-email"',
  ]);
  assertJsonContains(seededEmail, 'ada@example', 'seeded email should be observable before submit');

  await assertWaitSelector(context, 'label="Done" visible=true');
  const keyboardStatus = await runStep(context, 'read the visible software keyboard', [
    'keyboard',
    'status',
  ]);
  assert.equal(keyboardStatus.json?.data?.visible, true, JSON.stringify(keyboardStatus.json));

  const keyboardVisiblePath = path.join(context.artifactDir, 'keyboard-visible.png');
  await capturePng(context, 'capture visible input keyboard', keyboardVisiblePath);
  // The email field's return key reads "Done" and submits, so `keyboard dismiss` must refuse it
  // untapped; `keyboard enter` is the way to submit, and this field's submit hides the keyboard.
  const refused = await runStep(
    context,
    'refuse to dismiss through the Done return key',
    ['keyboard', 'dismiss'],
    { allowFailure: true },
  );
  assert.equal(refused.json?.success, false, JSON.stringify(refused.json));
  assert.equal(
    refused.json?.error?.details?.reason,
    'keyboard_dismiss_unavailable',
    JSON.stringify(refused.json),
  );
  assert.equal(refused.json?.error?.details?.dispatched, 'no', JSON.stringify(refused.json));
  await runStep(context, 'submit input keyboard through its return key', ['keyboard', 'enter']);
  await runStep(context, 'let the keyboard finish hiding', ['wait', '1000']);
  const hidden = await runStep(context, 'read keyboard after submit', ['keyboard', 'status']);
  assert.equal(hidden.json?.data?.visible, false, JSON.stringify(hidden.json));
  const keyboardHiddenPath = path.join(context.artifactDir, 'keyboard-hidden.png');
  await capturePng(context, 'capture hidden input keyboard', keyboardHiddenPath);
  assertFilesDiffer(
    keyboardVisiblePath,
    keyboardHiddenPath,
    'hiding the keyboard should change simulator pixels',
  );
  verifyCommand(
    context,
    C.keyboard,
    'dismiss refuses a Done return key untapped, and enter hides the keyboard while before/after pixels differ',
  );
  // Pins whether the keyboard hiding itself clears the field, independent of the coordinate
  // refocus + type steps that follow.
  const emailAfterDismiss = await runStep(context, 'read email after submit', [
    'get',
    'attrs',
    'id="field-email"',
  ]);
  assertJsonContains(
    emailAfterDismiss,
    'ada@example',
    'seeded email should survive the keyboard hiding, before any refocus or further typing',
  );

  const formSnapshot = await runStep(context, 'locate email coordinates', [
    'snapshot',
    '-i',
    '--debug',
  ]);
  const emailRect = requireNodeRect(formSnapshot, 'field-email');
  await runStep(context, 'focus email by snapshot-derived coordinates', [
    'focus',
    String(emailRect.x + emailRect.width / 2),
    String(emailRect.y + emailRect.height / 2),
  ]);
  await assertWaitSelector(context, 'role="keyboard" visible=true', { debug: true });
  const typedSuffix = await runStep(context, 'append email suffix from coordinate focus', [
    'type',
    '.test',
  ]);
  assert.ok(context.runnerLogPath, 'cold-launch open response should retain runnerLogPath');
  assert.equal(
    typedSuffix.json?.data?.textEntryRoute,
    'synthesized-first-responder',
    'bare iOS type should use the AX-independent first-responder route',
  );
  const email = await runStep(context, 'read typed email', ['get', 'attrs', 'id="field-email"']);
  assertJsonContains(email, 'ada@example.test', 'typed email suffix should be observable');
  verifyBehavior(
    context,
    'text-entry-keyboard-lifecycle',
    'fill showed the keyboard, enter hid it and changed pixels, and coordinate focus enabled typed text',
  );
  verifyCommand(context, C.focus, 'snapshot-derived coordinate focus directs subsequent typing');
  verifyCommand(
    context,
    C.type,
    'AX-independent first-responder typing appends a suffix to the coordinate-focused field',
  );

  await assertSnapshotBackendConformanceLive(context);
}

async function assertSnapshotBackendConformanceLive(context: LiveContext): Promise<void> {
  await runStep(context, 'submit keyboard before backend conformance capture', [
    'keyboard',
    'enter',
  ]);
  const fixture = loadSnapshotBackendConformanceFixture();
  const createAgentDeviceClient = await loadBuiltAgentDeviceClient();
  const evidence = [];

  for (const backend of SNAPSHOT_BACKEND_CONFORMANCE_TARGETS) {
    const client = createAgentDeviceClient(
      {
        session: context.session,
        stateDir: context.stateDir,
      },
      { transport: createSnapshotBackendConformanceTransport(backend, sendToDaemonTransport) },
    );
    const snapshot = await client.capture.snapshot({
      interactiveOnly: true,
      platform: 'ios',
      udid: context.udid,
    });
    assertSnapshotBackendConformance(snapshot, backend, fixture);
    if (backend === 'tree') {
      assert.equal(
        snapshot.snapshotQuality?.reasonCode,
        'requested-backend',
        'tree conformance capture must disclose that the force seam was honored',
      );
    }
    evidence.push(snapshotBackendEvidence(snapshot, backend));
  }

  const evidencePath = path.join(context.artifactDir, 'snapshot-backend-conformance.json');
  fs.writeFileSync(
    evidencePath,
    JSON.stringify({ fixture: fixture.screen, captures: evidence }, null, 2),
  );
}

async function assertCapture(context: LiveContext): Promise<void> {
  const screenshotPath = path.join(context.artifactDir, 'fixture-smoke.png');
  const screenshot = await runStep(context, 'capture fixture screenshot', [
    'screenshot',
    screenshotPath,
    '--scale',
    '0.5',
  ]);
  assertJsonContains(screenshot, screenshotPath, 'screenshot response should return artifact path');
  assertPngFile(screenshotPath);
  verifyCommand(context, C.screenshot, 'captured fixture file has a valid PNG signature');

  const recordingPath = path.join(context.artifactDir, 'fixture.mp4');
  const recording = await runStep(context, 'start screen recording', [
    'record',
    'start',
    recordingPath,
    '--hide-touches',
    '--debug',
  ]);
  assert.equal(recording.json?.data?.recording, 'started', JSON.stringify(recording.json));
  assert.equal(recording.json?.data?.recordingBackend, 'simctl recordVideo');
  assert.equal(recording.json?.data?.activeSessionApp?.bundleId, context.appId);
  await runStep(context, 'record a visible mutation', ['click', 'label="Form"']);
  await assertWaitText(context, 'Checkout form');
  const stopped = await runStep(context, 'stop screen recording', ['record', 'stop']);
  assert.equal(stopped.json?.data?.recording, 'stopped', JSON.stringify(stopped.json));
  await assertMp4File(recordingPath);
  verifyCommand(
    context,
    C.record,
    'active-session capture records a visible mutation into a playable MP4',
  );
}

async function assertClose(context: LiveContext): Promise<void> {
  await runStep(context, 'close fixture session', ['close']);
  const inventory = await runStep(context, 'verify fixture session released', ['session', 'list'], {
    commonFlags: false,
  });
  const sessions = Array.isArray(inventory.json?.data?.sessions)
    ? inventory.json.data.sessions
    : [];
  assert.equal(
    sessions.some((session: { name?: unknown }) => session.name === context.session),
    false,
    JSON.stringify(inventory.json),
  );
  verifyCommand(context, C.close, 'session inventory proves the fixture lease was removed');
}
