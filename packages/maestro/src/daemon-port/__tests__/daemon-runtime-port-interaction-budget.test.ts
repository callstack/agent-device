import { describe, expect, test } from 'vitest';
import { executeMaestroFlow, inspectMaestroFlow } from '@agent-device/maestro';
import { createDaemonMaestroRuntimePort } from '../daemon-runtime-port.ts';
import { MAESTRO_OBSERVATION_POLL_MS } from '../daemon-runtime-port-observation.ts';
import {
  makeDependencies,
  makeRuntimeEnvelope,
  noMaestroIncludeSources,
} from './daemon-runtime-port-fixtures.ts';

const BUDGET_MS = 7_000;
const WHEN_ABSENT = [
  '- runFlow:',
  '    when:',
  '      visible: Absent',
  '    commands:',
  '      - back',
];
const WHEN_POPUP = [
  '- runFlow:',
  '    when:',
  '      visible: Popup',
  '    commands:',
  '      - pressKey: Enter',
];
const TAP_ABSENT = ['- tapOn:', '    text: Absent', '    optional: true'];

/** Runs a flow on a fake clock. `Popup` is on screen from `popupAtMs` on. */
async function runFlow(
  lines: readonly string[],
  options: {
    popupAtMs?: number;
    popupGoneAtMs?: number;
    platform?: 'android' | 'ios';
    screenshotMs?: number;
    snapshotFailsAt?: (now: number) => boolean;
  } = {},
) {
  const clock = { value: 0 };
  const platform = options.platform ?? 'android';
  const calls: { command: string; at: number }[] = [];
  const node = (index: number, label: string) => ({
    index,
    type: 'Text',
    label,
    rect: { x: 20, y: 40 + index * 60, width: 120, height: 44 },
  });
  const port = createDaemonMaestroRuntimePort({
    ...makeRuntimeEnvelope({ flags: { platform, replayBackend: 'maestro' } }),
    invoke: async (request) => {
      calls.push({ command: request.command, at: clock.value });
      if (request.command === 'screenshot') clock.value += options.screenshotMs ?? 0;
      if (request.command !== 'snapshot') return { ok: true, data: {} };
      if (options.snapshotFailsAt?.(clock.value)) {
        return {
          ok: false,
          error: { code: 'COMMAND_FAILED', message: 'Window is transitioning.', retriable: true },
        };
      }
      const popup =
        clock.value >= (options.popupAtMs ?? Number.POSITIVE_INFINITY) &&
        clock.value < (options.popupGoneAtMs ?? Number.POSITIVE_INFINITY);
      return {
        ok: true,
        data: {
          createdAt: clock.value,
          nodes: [node(0, 'Home'), ...(popup ? [node(1, 'Popup')] : [])],
        },
      };
    },
    dependencies: makeDependencies(clock),
    platform,
  });
  const outcome = await executeMaestroFlow(
    inspectMaestroFlow(['appId: com.example.app', '---', ...lines].join('\n'), '/flows/main.yaml'),
    port,
    { platform, readSource: noMaestroIncludeSources, now: () => clock.value },
  );
  return {
    outcome,
    elapsedMs: clock.value,
    snapshots: calls.filter((call) => call.command === 'snapshot'),
    taps: calls.filter((call) => call.command === 'click').length,
    popupHandledAt: calls.find((call) => call.command === 'keyboard')?.at,
  };
}

describe('the 7 s default wait counts from the last interaction', () => {
  test('consecutive missed conditions share one budget and each observes the screen', async () => {
    const run = await runFlow(['- launchApp', ...WHEN_ABSENT, ...WHEN_ABSENT, ...WHEN_ABSENT]);

    expect(run.outcome).toMatchObject({ ok: true });
    expect(run.elapsedMs).toBe(BUDGET_MS);
    expect(run.snapshots.filter((call) => call.at === BUDGET_MS)).toHaveLength(3);
  });

  test('consecutive optional misses share one budget and do not renew it', async () => {
    const run = await runFlow(['- back', ...TAP_ABSENT, ...TAP_ABSENT, ...WHEN_ABSENT]);
    const settleMs = MAESTRO_OBSERVATION_POLL_MS;

    expect(run.outcome).toMatchObject({
      ok: true,
      warnings: [expect.any(String), expect.any(String)],
    });
    expect(run.elapsedMs).toBe(settleMs + BUDGET_MS);
    expect(run.snapshots.filter((call) => call.at === settleMs + BUDGET_MS)).toHaveLength(3);
  });

  test('an interaction renews the budget, so a late popup is found', async () => {
    const run = await runFlow([...WHEN_ABSENT, '- back', ...WHEN_POPUP], {
      popupAtMs: BUDGET_MS + 6_000,
    });

    expect(run.popupHandledAt).toBe(BUDGET_MS + 6_000 + MAESTRO_OBSERVATION_POLL_MS);
  });

  test('a popup that is on screen is found with no budget left', async () => {
    const run = await runFlow([...WHEN_ABSENT, ...WHEN_POPUP], { popupAtMs: BUDGET_MS + 1 });
    expect(run.popupHandledAt).toBeUndefined();

    const visible = await runFlow(['- back', ...WHEN_ABSENT, ...WHEN_POPUP], {
      popupAtMs: BUDGET_MS,
    });
    expect(visible.popupHandledAt).toBe(BUDGET_MS + MAESTRO_OBSERVATION_POLL_MS);
  });

  test('a snapshot kept from an earlier settle does not stand in for the last look', async () => {
    const run = await runFlow(['- inputText: hello', '- takeScreenshot: slow', ...WHEN_POPUP], {
      popupAtMs: 5_000,
      screenshotMs: BUDGET_MS,
    });

    expect(run.popupHandledAt).toBeDefined();
  });

  test('an old observation does not stand in for the last look', async () => {
    const run = await runFlow(
      [
        '- assertVisible: Popup',
        '- takeScreenshot: slow',
        '- tapOn:',
        '    text: Popup',
        '    optional: true',
      ],
      { platform: 'ios', popupAtMs: 0, popupGoneAtMs: 5_000, screenshotMs: BUDGET_MS },
    );

    expect(run.outcome).toMatchObject({ ok: true, warnings: [expect.any(String)] });
    expect(run.taps).toBe(0);
  });

  test('a transient read error with no budget left is still retried', async () => {
    const failing = (now: number) => now > BUDGET_MS && now < BUDGET_MS + 1_000;

    for (const step of [WHEN_ABSENT, TAP_ABSENT]) {
      const run = await runFlow([...WHEN_ABSENT, '- takeScreenshot: between', ...step], {
        screenshotMs: 1,
        snapshotFailsAt: failing,
      });
      expect(run.outcome).toMatchObject({ ok: true });
      expect(run.elapsedMs).toBe(BUDGET_MS + 1 + 1_000);
    }
  });

  test.each([
    ['inline', ['- runFlow:', '    commands:']],
    ['conditional', ['- runFlow:', '    when:', '      visible: Home', '    commands:']],
  ])('the end of an %s flow renews the budget only after an interaction', async (_name, flow) => {
    const nested = (lines: readonly string[]) => lines.map((line) => `      ${line}`);
    const interacted = await runFlow([
      ...flow,
      ...nested(['- back', ...WHEN_ABSENT]),
      ...WHEN_ABSENT,
    ]);
    const missed = await runFlow([...flow, ...nested(TAP_ABSENT), ...WHEN_ABSENT]);

    expect(interacted.elapsedMs).toBe(2 * BUDGET_MS);
    expect(missed.elapsedMs).toBe(BUDGET_MS);
  });

  test('required waits keep their whole timeout', async () => {
    const run = await runFlow([...WHEN_ABSENT, '- assertVisible: Popup'], {
      popupAtMs: BUDGET_MS + 16_000,
    });

    expect(run.outcome).toMatchObject({ ok: true });
  });
});
