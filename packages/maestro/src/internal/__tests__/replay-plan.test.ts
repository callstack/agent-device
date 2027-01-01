import { describe, expect, test, vi } from 'vitest';
import type { MaestroRuntimePort } from '../engine-types.ts';
import { parseMaestroProgram } from '../program-ir-parser.ts';
import { compileMaestroReplayPlan, evaluateMaestroReplayResume } from '../replay-plan.ts';
import { executeMaestroProgram } from './runtime-port-fixtures.ts';

describe('typed Maestro replay plan', () => {
  test('expands static hooks and includes while retaining runtime controls', async () => {
    const child = parseMaestroProgram('---\n- inputText: child\n', {
      sourcePath: '/flows/child.yaml',
    });
    const program = parseMaestroProgram(
      [
        'appId: com.example.app',
        'env:',
        '  FLOW: config',
        'onFlowStart:',
        '  - inputText: start',
        'onFlowComplete:',
        '  - inputText: complete',
        '---',
        '- repeat:',
        '    times: 2',
        '    commands:',
        '      - back',
        '- runFlow: ${INCLUDE}',
        '- runFlow:',
        '    when:',
        '      platform: iOS',
        '    commands:',
        '      - inputText: omitted',
        '- retry:',
        '    maxRetries: 1',
        '    commands:',
        '      - inputText: retry-body',
        '- runScript: setup.js',
      ].join('\n'),
      { sourcePath: '/flows/main.yaml' },
    );
    const loadProgram = vi.fn(async () => child);

    const plan = await compileMaestroReplayPlan(program, {
      baseDir: process.cwd(),
      platform: 'android',
      target: 'simulator',
      runtimeHints: { platform: 'android', metroHost: '127.0.0.1', metroPort: 8083 },
      defaults: { BUILTIN: 'default' },
      env: { INCLUDE: 'child.yaml', FLOW: 'runtime' },
      loadProgram,
    });

    expect(plan.steps.map((step) => step.command.kind)).toEqual([
      'inputText',
      'repeat',
      'inputText',
      'retry',
      'runScript',
      'inputText',
    ]);
    expect(plan.steps[1]).toMatchObject({
      kind: 'opaque',
      command: { kind: 'repeat', times: 2 },
      body: [expect.objectContaining({ command: expect.objectContaining({ kind: 'back' }) })],
    });
    expect(plan.steps[1]?.command).not.toHaveProperty('commands');
    expect(plan.steps[2]?.source.path).toBe('/flows/child.yaml');
    expect(plan.steps[3]).toMatchObject({
      kind: 'opaque',
      command: { kind: 'retry', maxRetries: 1 },
      body: [expect.objectContaining({ command: expect.objectContaining({ kind: 'inputText' }) })],
    });
    expect(plan.steps[3]?.command).not.toHaveProperty('commands');
    expect(plan.initialStaticEnv).toEqual({
      BUILTIN: 'default',
      FLOW: 'runtime',
      INCLUDE: 'child.yaml',
    });
    expect(plan.runtimeHints).toEqual({
      platform: 'android',
      metroHost: '127.0.0.1',
      metroPort: 8083,
    });
    expect(loadProgram).toHaveBeenCalledWith('child.yaml', '/flows/main.yaml');
    expect(Object.isFrozen(plan)).toBe(true);

    const changed = await compileMaestroReplayPlan(program, {
      baseDir: process.cwd(),
      platform: 'android',
      target: 'simulator',
      env: { INCLUDE: 'other.yaml' },
      loadProgram,
    });
    expect(changed.digest).not.toBe(plan.digest);

    const changedRuntime = await compileMaestroReplayPlan(program, {
      baseDir: process.cwd(),
      platform: 'android',
      target: 'simulator',
      runtimeHints: { platform: 'android', metroHost: '127.0.0.1', metroPort: 8084 },
      defaults: { BUILTIN: 'default' },
      env: { INCLUDE: 'child.yaml', FLOW: 'runtime' },
      loadProgram,
    });
    expect(changedRuntime.digest).not.toBe(plan.digest);

    expect(evaluateMaestroReplayResume(plan, { from: 2, planDigest: plan.digest })).toMatchObject({
      allowed: false,
      reason: expect.stringContaining('cannot be resumed'),
    });
    expect(evaluateMaestroReplayResume(plan, { from: 3, planDigest: plan.digest })).toMatchObject({
      allowed: false,
      reason: expect.stringContaining('cannot be skipped safely'),
    });
  });

  test.each([
    ["${maestro.platform == 'android'}", []],
    ["maestro.platform == '\\${NAME}'", []],
    ["maestro.platform == '${NAME}'", ['opaque']],
  ])('plans the condition %s for iOS', async (condition, kinds) => {
    const program = parseMaestroProgram(`---
- runFlow:
    when:
      true: ${JSON.stringify(condition)}
    commands:
      - back
`);

    const plan = await compileMaestroReplayPlan(program, {
      baseDir: process.cwd(),
      platform: 'ios',
    });

    expect(plan.steps.map((step) => step.kind)).toEqual(kinds);
  });

  test('refuses --from past a runScript or evalScript step, which can produce outputEnv values', async () => {
    // Each fixture puts its output-producing step first so the resume scan hits
    // that step's own no-skip branch rather than an unrelated opaque step first —
    // the shared `replay-plan.test.ts` fixture above only ever reaches its opaque
    // `repeat`/`retry` branch, leaving the runScript/evalScript branch untested.
    const runScriptPlan = await compileMaestroReplayPlan(
      parseMaestroProgram(['---', '- runScript: setup.js', '- inputText: after'].join('\n')),
      { baseDir: process.cwd(), platform: 'android', target: 'simulator' },
    );
    expect(
      evaluateMaestroReplayResume(runScriptPlan, { from: 2, planDigest: runScriptPlan.digest }),
    ).toMatchObject({
      allowed: false,
      reason: 'step 1 (runScript) can produce outputEnv values and cannot be skipped safely.',
    });

    const evalScriptPlan = await compileMaestroReplayPlan(
      parseMaestroProgram(
        ['---', '- evalScript: ${output.x = 1}', '- inputText: after'].join('\n'),
      ),
      { baseDir: process.cwd(), platform: 'android', target: 'simulator' },
    );
    expect(
      evaluateMaestroReplayResume(evalScriptPlan, { from: 2, planDigest: evalScriptPlan.digest }),
    ).toMatchObject({
      allowed: false,
      reason: 'step 1 (evalScript) can produce outputEnv values and cannot be skipped safely.',
    });
  });

  test('the end of a flattened runFlow does not change the digest', async () => {
    const plan = await compileMaestroReplayPlan(
      parseMaestroProgram(
        [
          '---',
          '- repeat:',
          '    times: 1',
          '    commands:',
          '      - runFlow:',
          '          commands:',
          '            - back',
          '- runFlow:',
          '    commands:',
          '      - back',
        ].join('\n'),
      ),
      { baseDir: '/flows', platform: 'android' },
    );

    expect(plan.steps.at(-1)?.endsFlowsOfLength).toEqual([1]);
    // Computed before plans recorded where a flattened flow ends (a11fa3eb07).
    expect(plan.digest).toBe('1510c07fadf8f54dc4a99774effc9447b96c161689010210341b32f626e7e097');
  });

  test('executes from a stable plan index and reports plan ordinals', async () => {
    const program = parseMaestroProgram('---\n- inputText: first\n- inputText: second\n');
    const execute = vi.fn(async (request) => {
      request.invalidateObservation();
      return {};
    });
    const observer = { commandStarted: vi.fn() };
    const port: MaestroRuntimePort = {
      execute,
      observe: vi.fn(async ({ generation }) => ({ generation, matched: true })),
    };

    const initialPlan = await compileMaestroReplayPlan(program, { baseDir: process.cwd() });
    await executeMaestroProgram(program, port, {
      from: 2,
      planDigest: initialPlan.digest,
      observer,
    });

    expect(execute).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        command: expect.objectContaining({ text: 'second' }),
        env: {},
      }),
    );
    expect(observer.commandStarted).toHaveBeenCalledWith(
      expect.objectContaining({ stepIndex: 2, stepTotal: 2 }),
    );
  });
});
