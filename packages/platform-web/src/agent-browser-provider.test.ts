import { bindTestCommandHost, withNodeRuntime } from '@agent-device/test-kit';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { beforeEach, test, vi } from 'vitest';
import {
  agentBrowserBatchResult,
  agentBrowserJsonResult,
  managedAgentBrowserCliArgs,
  mkdtempForTestSync,
  withManagedAgentBrowserProvider,
} from './__tests__/test-utils.ts';

const { providerStartupCleanupMock } = vi.hoisted(() => ({
  providerStartupCleanupMock: vi.fn(),
}));

vi.mock('./agent-browser-lifecycle.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./agent-browser-lifecycle.ts')>();
  return {
    ...actual,
    cleanupManagedAgentBrowserOrphansForProviderStartup: providerStartupCleanupMock,
  };
});

import { createAgentBrowserWebProvider } from './agent-browser-provider.ts';
import { buildSelectFocusedContentEvalScript } from './agent-browser-select-content.ts';
import type { WebSnapshotResult } from '@agent-device/contracts/web-provider';
import { withCommandExecutorOverride, type ExecResult } from '@agent-device/host-kit/command';
import { AppError, createRequestCanceledError } from '@agent-device/kernel/errors';
import { buildSelectorChainForNode, resolveRecordedTarget } from '@agent-device/selectors';
import { attachRefs } from '@agent-device/kernel/snapshot';
import { createWebHostStub } from './toolbox.fixtures.ts';

bindTestCommandHost();

type AgentBrowserCall = {
  cmd: string;
  args: readonly string[];
  stdin?: string;
};

const mockProviderStartupCleanup = vi.mocked(providerStartupCleanupMock);

beforeEach(() => {
  mockProviderStartupCleanup.mockReset();
});

test('agent-browser provider keys its browser on its backend key as given', async () => {
  await withManagedAgentBrowserProvider({ session: 'p_web-session' }, async (provider) => {
    const calls: AgentBrowserCall[] = [];
    await withCommandExecutorOverride(recordingExecutor(calls), async () => {
      await provider.open('https://example.test');
    });
    assert.deepEqual(
      calls.map((call) => call.args),
      [['open', 'https://example.test', '--json', '--session', 'p_web-session']],
    );
  });
});

test('agent-browser provider maps supported operations to session-scoped JSON commands', async () => {
  await withManagedAgentBrowserProvider({ session: 'web-session' }, async (provider) => {
    const calls: AgentBrowserCall[] = [];

    await withCommandExecutorOverride(recordingExecutor(calls), async () => {
      await provider.open('https://example.test');
      const startRecording = await provider.startRecording?.('/tmp/clip.webm');
      await provider.screenshot('/tmp/page.png', { fullscreen: true });
      await provider.setViewport(1280, 900);
      await provider.click(10.4, 20.6);
      await provider.clickRef?.('@e3');
      await provider.hover?.(30.2, 40.7);
      await provider.hoverRef?.('@e5');
      await provider.fill(11, 22, 'Ada');
      await provider.fill(11, 22, '');
      await provider.fillRef?.('@e2', 'Grace');
      await provider.typeText('hello');
      await provider.scroll('down', { pixels: 400 });
      const scrollResult = await provider.scroll('up', { pixels: 100, durationMs: 120 });
      assert.deepEqual(scrollResult, { durationMs: 120 });
      const stopRecording = await provider.stopRecording?.();
      await provider.close();

      assert.equal(startRecording, undefined);
      assert.equal(stopRecording, undefined);
    });

    assert.deepEqual(
      calls.map((call) => call.args),
      [
        ['open', 'https://example.test', '--json', '--session', 'web-session'],
        ['record', 'start', '/tmp/clip.webm', '--json', '--session', 'web-session'],
        ['screenshot', '--full', '/tmp/page.png', '--json', '--session', 'web-session'],
        ['set', 'viewport', '1280', '900', '--json', '--session', 'web-session'],
        ['batch', '--bail', '--json', '--session', 'web-session'],
        ['click', '@e3', '--json', '--session', 'web-session'],
        // hover is a bare pointer move: no button transition follows (#1783).
        ['batch', '--bail', '--json', '--session', 'web-session'],
        ['hover', '@e5', '--json', '--session', 'web-session'],
        ['batch', '--bail', '--json', '--session', 'web-session'],
        ['eval', buildSelectFocusedContentEvalScript(11, 22), '--json', '--session', 'web-session'],
        ['batch', '--json', '--session', 'web-session'],
        // The empty fill (#2063) deletes the in-page selection instead of typing zero
        // characters over it, which would leave the old value intact.
        ['batch', '--bail', '--json', '--session', 'web-session'],
        ['eval', buildSelectFocusedContentEvalScript(11, 22), '--json', '--session', 'web-session'],
        ['press', 'Backspace', '--json', '--session', 'web-session'],
        ['batch', '--json', '--session', 'web-session'],
        ['batch', '--json', '--session', 'web-session'],
        ['scroll', 'down', '400', '--json', '--session', 'web-session'],
        ['scroll', 'up', '34', '--json', '--session', 'web-session'],
        ['scroll', 'up', '33', '--json', '--session', 'web-session'],
        ['scroll', 'up', '33', '--json', '--session', 'web-session'],
        ['record', 'stop', '--json', '--session', 'web-session'],
        ['close', '--json', '--session', 'web-session'],
      ],
    );
    // Typed text reaches the backend only on stdin, never in its process-table-visible argv.
    const batches = calls
      .filter((call) => call.args[0] === 'batch')
      .map((call) => JSON.parse(call.stdin ?? '') as string[][]);
    assert.deepEqual(
      batches.filter((commands) => commands[0]![0] !== 'eval'),
      [[['keyboard', 'type', 'Ada']], [['fill', '@e2', 'Grace']], [['keyboard', 'type', 'hello']]],
    );
    // Each point send is one window check followed by the pointer commands.
    assert.deepEqual(
      batches
        .filter((commands) => commands[0]![0] === 'eval')
        .map((commands) => commands.slice(1).map((command) => command.join(' '))),
      [
        ['mouse move 10 21', 'mouse down', 'mouse up'],
        ['mouse move 30 41'],
        ['mouse move 11 22', 'mouse down', 'mouse up'],
        ['mouse move 11 22', 'mouse down', 'mouse up'],
      ],
    );
  });
});

test('agent-browser provider keeps typed text out of argv and error details when a text entry fails', async () => {
  await withManagedAgentBrowserProvider({ session: 'web-session' }, async (provider) => {
    const secret = 'hunter2-secret';
    const calls: AgentBrowserCall[] = [];
    const executor = async (
      cmd: string,
      args: readonly string[],
      options: { stdin?: string | Buffer },
    ): Promise<ExecResult> => {
      const cliArgs = recordAgentBrowserCall(calls, cmd, args, options.stdin);
      if (cliArgs[0] === 'eval')
        return agentBrowserJsonResult({ success: true, data: { result: 'selected' } });
      if (cliArgs[0] !== 'batch') return agentBrowserJsonResult({ success: true, data: {} });
      const [command] = JSON.parse(String(options.stdin)) as string[][];
      if (command![0] === 'eval') return agentBrowserBatchResult(options.stdin);
      // The backend prints the entry list and exits 1 when an entry fails; its error text is not
      // carried, because nothing proves it never quotes the text.
      return agentBrowserJsonResult(
        [{ command, error: `could not type ${secret}`, result: null, success: false }],
        1,
      );
    };
    await withCommandExecutorOverride(executor, async () => {
      for (const [attempt, command, hint] of [
        [async () => await provider.fillRef?.('@e9', secret), 'fill', /snapshot -i/],
        [() => provider.typeText(secret), 'keyboard type', /Focus the field again/],
        [() => provider.fill(11, 22, secret), 'keyboard type', /snapshot -i/],
      ] as const) {
        await assert.rejects(attempt, (error: unknown) => {
          assert.ok(error instanceof AppError);
          assert.equal(error.code, 'COMMAND_FAILED');
          assert.ok(error.message.startsWith(`agent-browser ${command} failed`), error.message);
          assert.equal(error.details?.reason, 'text-entry-failed');
          assert.match(String(error.details?.hint), hint);
          assert.equal(error.message.includes(secret), false);
          assert.equal(JSON.stringify(error.details).includes(secret), false);
          return true;
        });
      }
    });
    for (const call of calls) assert.equal(call.args.includes(secret), false);
  });
});

test('agent-browser provider keeps typed text out of every backend failure shape', async () => {
  const secret = 'hunter2-secret';
  const shapes: Record<string, ExecResult> = {
    // Not JSON at all: the generic parser would quote stdout and stderr.
    'non-JSON output': { stdout: `typed ${secret}`, stderr: `echo ${secret}`, exitCode: 1 },
    // A failure envelope: its error text and message are the backend's.
    'failure envelope': agentBrowserJsonResult({ success: false, error: `bad ${secret}` }, 1),
    // A JSON object with a non-zero exit: the generic path would quote stdout and stderr.
    'object with a non-zero exit': {
      stdout: JSON.stringify({ data: { typed: secret } }),
      stderr: `stderr ${secret}`,
      exitCode: 2,
    },
  };
  await withManagedAgentBrowserProvider({ session: 'web-session' }, async (provider) => {
    for (const [shape, result] of Object.entries(shapes)) {
      await withCommandExecutorOverride(
        async () => result,
        async () => {
          await assert.rejects(provider.typeText(secret), (error: unknown) => {
            assert.ok(error instanceof AppError, shape);
            assert.equal(error.code, 'COMMAND_FAILED', shape);
            assert.equal(error.message, 'agent-browser keyboard type failed', shape);
            assert.equal(error.cause, undefined, shape);
            assert.equal(JSON.stringify(error.details).includes(secret), false, shape);
            return true;
          });
        },
      );
    }
  });
});

test('agent-browser provider keeps a text entry failure from before the command ran intact', async () => {
  await withManagedAgentBrowserProvider({ session: 'web-session' }, async (provider) => {
    const missing = new AppError('TOOL_MISSING', 'agent-browser backend is not installed', {
      hint: 'Run `agent-device web setup` to install the managed web backend.',
    });
    const canceled = createRequestCanceledError({ cmd: 'node' });
    for (const failure of [missing, canceled]) {
      await withCommandExecutorOverride(
        async () => {
          throw failure;
        },
        async () => {
          await assert.rejects(provider.typeText('hunter2-secret'), (error: unknown) => {
            assert.ok(error instanceof AppError);
            assert.equal(error.code, failure.code);
            assert.equal(error.message, failure.message);
            assert.equal(error.details?.hint, failure.details?.hint);
            assert.equal(error.details?.reason, failure.details?.reason);
            return true;
          });
        },
      );
    }
  });
});

test('agent-browser provider keeps a text entry timeout but drops the output it captured', async () => {
  const secret = 'hunter2-secret';
  await withManagedAgentBrowserProvider({ session: 'web-session' }, async (provider) => {
    await withCommandExecutorOverride(
      async () => {
        throw new AppError('COMMAND_FAILED', 'node timed out after 30000ms', {
          stdout: `typed ${secret}`,
          stderr: '',
          exitCode: 1,
          timeoutMs: 30_000,
        });
      },
      async () => {
        await assert.rejects(provider.typeText(secret), (error: unknown) => {
          assert.ok(error instanceof AppError);
          assert.equal(error.message, 'node timed out after 30000ms');
          assert.equal(error.details?.timeoutMs, 30_000);
          assert.equal(error.cause, undefined);
          assert.equal(JSON.stringify(error.details).includes(secret), false);
          return true;
        });
      },
    );
  });
});

test('agent-browser provider refuses a text entry answer that echoes another command', async () => {
  await withManagedAgentBrowserProvider({ session: 'web-session' }, async (provider) => {
    const executor = async (): Promise<ExecResult> =>
      agentBrowserJsonResult([
        { command: ['keyboard', 'type', 'other'], error: null, result: {}, success: true },
      ]);
    await withCommandExecutorOverride(executor, async () => {
      await assert.rejects(provider.typeText('hello'), (error: unknown) => {
        assert.ok(error instanceof AppError);
        assert.equal(error.details?.reason, 'text-entry-result-unusable');
        return true;
      });
    });
  });
});

test('agent-browser provider runs provider-startup cleanup before the first managed command', async () => {
  const events: string[] = [];
  mockProviderStartupCleanup.mockImplementation(async () => {
    events.push('provider-startup-cleanup');
  });

  await withManagedAgentBrowserProvider(
    { session: 'web-session', openWebSessionNames: () => [] },
    async (provider) => {
      await withCommandExecutorOverride(
        async (_cmd, args) => {
          events.push(`agent-browser ${managedAgentBrowserCliArgs(args)[0] ?? ''}`);
          return agentBrowserJsonResult({ success: true, data: {} });
        },
        async () => await provider.open('https://example.test'),
      );
    },
  );

  assert.deepEqual(events, ['provider-startup-cleanup', 'agent-browser open']);
  assert.equal(mockProviderStartupCleanup.mock.calls.length, 1);
  const cleanupOptions = mockProviderStartupCleanup.mock.calls[0]?.[1] as Record<string, unknown>;
  // The cleanup is reported through the host the plugin was set up with, so the stub shows it here.
  assert.equal(typeof cleanupOptions.emitDiagnostic, 'function');
  assert.deepEqual(
    {
      env: cleanupOptions.env,
      openWebSessionNames: cleanupOptions.openWebSessionNames,
      startingSession: cleanupOptions.startingSession,
    },
    {
      env: process.env,
      openWebSessionNames: [],
      startingSession: 'web-session',
    },
  );
});

test('agent-browser provider ignores provider-startup cleanup failures', async () => {
  const calls: AgentBrowserCall[] = [];
  mockProviderStartupCleanup.mockRejectedValue(new Error('ps failed'));

  await withManagedAgentBrowserProvider(
    { session: 'web-session', openWebSessionNames: () => [] },
    async (provider) => {
      await withCommandExecutorOverride(recordingExecutor(calls), async () => {
        await provider.open('https://example.test');
      });
    },
  );

  assert.deepEqual(
    calls.map((call) => call.args),
    [['open', 'https://example.test', '--json', '--session', 'web-session']],
  );
  assert.equal(mockProviderStartupCleanup.mock.calls.length, 1);
});

test('agent-browser provider normalizes snapshot refs, labels, values, and parents', async () => {
  await withManagedAgentBrowserProvider({ session: 'web-session' }, async (provider) => {
    const calls: AgentBrowserCall[] = [];
    const snapshot = await withCommandExecutorOverride(
      snapshotExecutor(calls),
      async () => await provider.snapshot({ interactiveOnly: true, depth: 4, scope: '#main' }),
    );

    assert.deepEqual(calls[0]?.args, [
      'snapshot',
      '--interactive',
      '--depth',
      '4',
      '--selector',
      '#main',
      '--json',
      '--session',
      'web-session',
    ]);
    assert.equal(calls.length, 1);
    assertNormalizedSnapshot(snapshot);
    assertRoleSelectorResolves(snapshot);
  });
});

test('agent-browser provider passes snapshot cancellation to the CLI process', async () => {
  await withManagedAgentBrowserProvider({ session: 'web-session' }, async (provider) => {
    const controller = new AbortController();
    let receivedSignal: AbortSignal | undefined;

    await withCommandExecutorOverride(
      async (_cmd, _args, options) => {
        receivedSignal = options?.signal;
        return agentBrowserJsonResult({
          success: true,
          data: { nodes: [], refs: [], truncated: false },
        });
      },
      async () => await provider.snapshot({ signal: controller.signal }),
    );

    assert.equal(receivedSignal, controller.signal);
  });
});

test('agent-browser provider dumps session network requests', async () => {
  await withManagedAgentBrowserProvider({ session: 'web-session' }, async (provider) => {
    const calls: AgentBrowserCall[] = [];
    const executor = async (cmd: string, args: readonly string[]): Promise<ExecResult> => {
      recordAgentBrowserCall(calls, cmd, args);
      return agentBrowserJsonResult({
        success: true,
        data: {
          requests: [
            {
              headers: { Authorization: 'Bearer test', Accept: 'application/json' },
              method: 'GET',
              mimeType: 'application/json',
              requestId: 'req-1',
              resourceType: 'fetch',
              responseHeaders: { 'content-type': 'application/json' },
              status: 200,
              timestamp: 1_782_119_299_500,
              url: 'https://example.test/api',
            },
          ],
        },
      });
    };
    const network = await withCommandExecutorOverride(
      executor,
      async () => await provider.dumpNetwork?.({ include: 'headers', limit: 5 }),
    );
    const summary = await withCommandExecutorOverride(
      executor,
      async () => await provider.dumpNetwork?.({ include: 'summary', limit: 5 }),
    );

    assert.deepEqual(
      calls.map((call) => call.args),
      [
        ['network', 'requests', '--json', '--session', 'web-session'],
        ['network', 'requests', '--json', '--session', 'web-session'],
      ],
    );
    assert.deepEqual(network, {
      entries: [
        {
          timestamp: '2026-06-22T09:08:19.500Z',
          method: 'GET',
          url: 'https://example.test/api',
          status: 200,
          requestHeaders: { Authorization: 'Bearer test', Accept: 'application/json' },
          responseHeaders: { 'content-type': 'application/json' },
          metadata: {
            requestId: 'req-1',
            resourceType: 'fetch',
            mimeType: 'application/json',
          },
        },
      ],
      backend: 'agent-browser',
      redacted: false,
    });
    const summaryEntry = summary?.entries[0];
    assert.equal(summaryEntry?.requestHeaders, undefined);
    assert.equal(summaryEntry?.responseHeaders, undefined);
  });
});

test('agent-browser provider probes page audio through eval', async () => {
  await withManagedAgentBrowserProvider({ session: 'web-session' }, async (provider) => {
    const calls: AgentBrowserCall[] = [];
    const audio = await withCommandExecutorOverride(
      async (cmd, args) => {
        recordAgentBrowserCall(calls, cmd, args);
        return agentBrowserJsonResult({
          success: true,
          data: {
            origin: 'http://localhost:19006',
            result: {
              audio: 'probe',
              state: 'running',
              active: true,
              heard: true,
              source: 'media-elements',
              backend: 'agent-browser',
              durationMs: 7500,
              elapsedMs: 1000,
              bucketMs: 500,
              sampleCount: 2,
              mediaElementCount: 1,
              sourceCount: 1,
              rmsDbfs: [-30, -24],
              peakDbfs: [-18, -12],
              notes: ['Audio probe samples HTML media elements exposed by captureStream().'],
            },
          },
        });
      },
      async () =>
        await provider.probeAudio?.({
          action: 'start',
          durationMs: 7500,
          bucketMs: 500,
        }),
    );

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.args[0], 'eval');
    assert.match(calls[0]?.args[1] ?? '', /__agentDeviceAudioProbe/);
    assert.deepEqual(calls[0]?.args.slice(2), ['--json', '--session', 'web-session']);
    assert.deepEqual(audio, {
      audio: 'probe',
      state: 'running',
      active: true,
      heard: true,
      source: 'media-elements',
      backend: 'agent-browser',
      durationMs: 7500,
      elapsedMs: 1000,
      bucketMs: 500,
      sampleCount: 2,
      mediaElementCount: 1,
      sourceCount: 1,
      rmsDbfs: [-30, -24],
      peakDbfs: [-18, -12],
      startedAt: undefined,
      stoppedAt: undefined,
      reason: undefined,
      notes: ['Audio probe samples HTML media elements exposed by captureStream().'],
    });
  });
});

test('agent-browser provider generated audio probe script samples streams discovered after start', async () => {
  await withManagedAgentBrowserProvider({ session: 'web-session' }, async (provider) => {
    const calls: AgentBrowserCall[] = [];
    const page = createAudioProbeScriptPage();
    const executor = async (cmd: string, args: readonly string[]): Promise<ExecResult> => {
      const cliArgs = recordAgentBrowserCall(calls, cmd, args);
      assert.equal(cliArgs[0], 'eval');
      const script = cliArgs[1];
      if (typeof script !== 'string') throw new Error('Expected generated eval script');
      if (calls.length === 2) page.audio.srcObject = page.stream;
      return agentBrowserJsonResult({
        success: true,
        data: {
          origin: 'http://localhost:19006',
          result: page.evaluate(script),
        },
      });
    };

    const start = await withCommandExecutorOverride(
      executor,
      async () =>
        await provider.probeAudio?.({
          action: 'start',
          durationMs: 5000,
          bucketMs: 1000,
        }),
    );
    const status = await withCommandExecutorOverride(
      executor,
      async () =>
        await provider.probeAudio?.({
          action: 'status',
          durationMs: 5000,
          bucketMs: 1000,
        }),
    );

    assert.equal(start?.sourceCount, 0);
    assert.equal(start?.sampleCount, 0);
    assert.equal(status?.heard, true);
    assert.equal(status?.sourceCount, 1);
    assert.deepEqual(status?.rmsDbfs, [-6]);
    assert.deepEqual(status?.peakDbfs, [-6]);
    assert.equal(page.createdStreamSources, 1);
    assert.deepEqual(
      calls.map((call) => call.args.slice(0, 3)),
      [
        ['eval', calls[0]?.args[1] ?? '', '--json'],
        ['eval', calls[1]?.args[1] ?? '', '--json'],
      ],
    );
  });
});

test('agent-browser provider adds doctor guidance for missing binary and invalid JSON', async () => {
  // Pin a web-supported Node version so the missing-binary path yields the
  // setup hint instead of the Node upgrade hint on Node <24 hosts.
  await withNodeRuntime({ version: '24.0.0' }, async () => {
    const missingStateDir = mkdtempForTestSync('agent-device-web-provider-missing-');
    try {
      const provider = createAgentBrowserWebProvider({
        toolbox: createWebHostStub({ stateDir: missingStateDir }).toolbox,
        stateDir: missingStateDir,
      });
      await assert.rejects(
        async () => await provider.open('https://example.test'),
        (error: unknown) =>
          error instanceof AppError &&
          error.code === 'TOOL_MISSING' &&
          error.details?.hint ===
            'Run `agent-device web setup` to install the managed web backend.',
      );
    } finally {
      fs.rmSync(missingStateDir, { recursive: true, force: true });
    }

    await withManagedAgentBrowserProvider({}, async (installedProvider) => {
      await assert.rejects(
        () =>
          withCommandExecutorOverride(
            async () => ({ stdout: 'not-json', stderr: '', exitCode: 0 }),
            async () => await installedProvider.open('https://example.test'),
          ),
        (error: unknown) =>
          error instanceof AppError &&
          error.code === 'COMMAND_FAILED' &&
          error.message === 'agent-browser returned invalid JSON' &&
          typeof error.details?.hint === 'string',
      );
    });
  });
});

test('agent-browser provider preserves Node version guidance for missing managed backend', async () => {
  await withNodeRuntime({ version: '22.19.0' }, async () => {
    const missingStateDir = mkdtempForTestSync('agent-device-web-provider-node-');
    try {
      const provider = createAgentBrowserWebProvider({
        toolbox: createWebHostStub({ stateDir: missingStateDir }).toolbox,
        stateDir: missingStateDir,
      });
      await assert.rejects(
        async () => await provider.open('https://example.test'),
        (error: unknown) =>
          error instanceof AppError &&
          error.code === 'TOOL_MISSING' &&
          error.details?.hint === 'Web automation requires Node 24+; current Node is v22.19.0.' &&
          error.details?.version === '0.39.0' &&
          typeof error.details?.installDir === 'string',
      );
    } finally {
      fs.rmSync(missingStateDir, { recursive: true, force: true });
    }
  });
});

function recordingExecutor(calls: AgentBrowserCall[], selectionResult: string = 'selected') {
  return async (
    cmd: string,
    args: readonly string[],
    options: { stdin?: string | Buffer } = {},
  ): Promise<ExecResult> => {
    const cliArgs = recordAgentBrowserCall(calls, cmd, args, options.stdin);
    if (cliArgs[0] === 'batch') {
      const commands = JSON.parse(String(options.stdin)) as string[][];
      return agentBrowserJsonResult(
        commands.map((command) => ({ command, error: null, result: {}, success: true })),
      );
    }
    return agentBrowserJsonResult({
      success: true,
      data: cliArgs[0] === 'eval' ? { result: selectionResult } : {},
    });
  };
}

function recordAgentBrowserCall(
  calls: AgentBrowserCall[],
  cmd: string,
  args: readonly string[],
  stdin?: string | Buffer,
): string[] {
  const cliArgs = managedAgentBrowserCliArgs(args);
  calls.push({ cmd, args: cliArgs, ...(typeof stdin === 'string' ? { stdin } : {}) });
  return cliArgs;
}

/**
 * The capture-only half of the backend's answers. The geometry the capture asks for is answered by
 * `agent-browser-provider-rects.test.ts`, which owns the batch contract.
 */
function snapshotExecutor(calls: AgentBrowserCall[]) {
  return async (cmd: string, args: readonly string[]): Promise<ExecResult> => {
    const cliArgs = recordAgentBrowserCall(calls, cmd, args);
    if (cliArgs[0] === 'snapshot') return snapshotPayload();
    return agentBrowserJsonResult({ success: true, data: {} });
  };
}

function assertNormalizedSnapshot(snapshot: WebSnapshotResult): void {
  const nodesWithoutRects = snapshot.nodes.map(({ rect: _rect, ...node }) => node);
  assert.deepEqual(nodesWithoutRects, [
    expectedNode(0, 'heading', 'Welcome', undefined, 0, undefined),
    expectedNode(1, 'textbox', 'Name', 'Ada', 1, undefined, 0),
    expectedNode(2, 'button', 'Save', undefined, 1, undefined, 0),
    expectedNode(3, 'link', 'Docs', undefined, 1, undefined, 0),
  ]);
}

function assertRoleSelectorResolves(snapshot: WebSnapshotResult): void {
  const nodesWithRefs = attachRefs(snapshot.nodes);
  const selectorChain = buildSelectorChainForNode(nodesWithRefs[2]!, 'web');
  assert.deepEqual(selectorChain, ['role="button" label="Save"', 'label="Save"']);
  const resolved = resolveRecordedTarget(selectorChain[0]!, nodesWithRefs, {
    platform: 'web',
    requireRect: false,
    ambiguity: 'fail-closed',
  });
  assert.equal(resolved.kind === 'resolved' ? resolved.winner.label : undefined, 'Save');
}

function expectedNode(
  index: number,
  type: string,
  label: string,
  value: string | undefined,
  depth: number,
  rect: { x: number; y: number; width: number; height: number } | undefined,
  parentIndex?: number,
) {
  return {
    index,
    // The web normalizer now preserves the backend ref on each node. This fixture's
    // refs happen to be dense in tree order, so the ref matches the positional `e{index}`.
    ref: `e${index + 1}`,
    type,
    role: type,
    label,
    value,
    depth,
    enabled: undefined,
    focused: undefined,
    ...(parentIndex === undefined ? {} : { parentIndex }),
    ...(rect ? { rect } : {}),
  };
}

function snapshotPayload(): ExecResult {
  return agentBrowserJsonResult({
    success: true,
    data: {
      refs: {
        e1: { role: 'heading', name: 'Welcome' },
        e2: { role: 'textbox', name: 'Name' },
        e3: { role: 'button', name: 'Save' },
        e4: { role: 'link', name: 'Docs' },
      },
      snapshot: [
        '- heading "Welcome" [ref=e1]',
        '  - textbox "Name" [ref=e2]: Ada',
        '  - button "Save" [ref=e3]',
        '  - link "Docs" [ref=e4]',
      ].join('\n'),
      truncated: false,
    },
  });
}

type AudioProbeScriptPage = {
  audio: { currentSrc: string; readyState: number; src: string; srcObject: FakeMediaStream | null };
  createdStreamSources: number;
  evaluate: (script: string) => unknown;
  stream: FakeMediaStream;
};

type FakeMediaStream = {
  getAudioTracks: () => Array<Record<string, never>>;
};

type FakeTimer = {
  active: boolean;
};

class FakeAudioNode {
  readonly connections: FakeAudioNode[] = [];

  connect(target: FakeAudioNode): FakeAudioNode {
    this.connections.push(target);
    return target;
  }

  disconnect(): void {
    this.connections.length = 0;
  }
}

class FakeAnalyserNode extends FakeAudioNode {
  fftSize = 0;

  getFloatTimeDomainData(buffer: Float32Array): void {
    buffer.fill(0.5);
  }
}

class FakeAudioContext {
  readonly destination = new FakeAudioNode();
  private readonly onMediaStreamSource: () => void;
  state: 'running' | 'closed' = 'running';

  constructor(onMediaStreamSource: () => void) {
    this.onMediaStreamSource = onMediaStreamSource;
  }

  createAnalyser(): FakeAnalyserNode {
    return new FakeAnalyserNode();
  }

  createGain(): FakeAudioNode & { gain: { value: number } } {
    return Object.assign(new FakeAudioNode(), { gain: { value: 1 } });
  }

  createMediaElementSource(): FakeAudioNode {
    return new FakeAudioNode();
  }

  createMediaStreamSource(): FakeAudioNode {
    this.onMediaStreamSource();
    return new FakeAudioNode();
  }

  close(): Promise<void> {
    this.state = 'closed';
    return Promise.resolve();
  }

  resume(): Promise<void> {
    this.state = 'running';
    return Promise.resolve();
  }
}

function createAudioProbeScriptPage(): AudioProbeScriptPage {
  const timers = new Set<FakeTimer>();
  const audio = {
    currentSrc: '',
    readyState: 0,
    src: '',
    srcObject: null as FakeMediaStream | null,
  };
  const stream = { getAudioTracks: () => [{}] };
  let createdStreamSources = 0;
  const windowObject: Record<string, unknown> = {
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  windowObject.AudioContext = class extends FakeAudioContext {
    constructor() {
      super(() => {
        createdStreamSources += 1;
      });
    }
  };
  const documentObject = {
    querySelectorAll: (selector: string) => (selector === 'audio,video' ? [audio] : []),
  };
  const setTimer = (): FakeTimer => {
    const timer = { active: true };
    timers.add(timer);
    return timer;
  };
  const clearTimer = (timer: FakeTimer | undefined): void => {
    if (timer) timer.active = false;
  };

  return {
    audio,
    get createdStreamSources() {
      return createdStreamSources;
    },
    stream,
    evaluate(script: string): unknown {
      const run = new Function(
        'window',
        'document',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
        `return ${script};`,
      ) as (
        window: Record<string, unknown>,
        document: typeof documentObject,
        setInterval: () => FakeTimer,
        clearInterval: (timer: FakeTimer | undefined) => void,
        setTimeout: () => FakeTimer,
        clearTimeout: (timer: FakeTimer | undefined) => void,
      ) => unknown;
      return run(windowObject, documentObject, setTimer, clearTimer, setTimer, clearTimer);
    },
  };
}

/**
 * #2432: `amount` is a fraction of the viewport axis everywhere else, and the browser scrolls by
 * CSS pixels. Passing it through raw made `scroll down 0.5` travel half a pixel.
 */
test('a relative scroll amount reaches agent-browser as pixels, not as the fraction itself', async () => {
  await withManagedAgentBrowserProvider({ session: 'web-session' }, async (provider) => {
    const calls: AgentBrowserCall[] = [];

    await withCommandExecutorOverride(recordingExecutor(calls), async () => {
      await provider.scroll('down', { amount: 0.6 });
      await provider.scroll('down', { amount: 1.2 });
      await provider.scroll('down', undefined);
    });

    assert.deepEqual(
      calls.map((call) => call.args),
      [
        ['scroll', 'down', '300', '--json', '--session', 'web-session'],
        ['scroll', 'down', '600', '--json', '--session', 'web-session'],
        ['scroll', 'down', '--json', '--session', 'web-session'],
      ],
    );
  });
});

test('agent-browser provider sends no pointer input to a point outside the window', async () => {
  await withManagedAgentBrowserProvider({ session: 'web-session' }, async (provider) => {
    const sent: string[] = [];
    // Runs the provider's own window check against a 640x480 window, the way `--bail` would.
    const executor = async (
      _cmd: string,
      args: readonly string[],
      options: { stdin?: string | Buffer },
    ): Promise<ExecResult> => {
      assert.deepEqual(args.slice(1, 3), ['batch', '--bail']);
      const [check, ...input] = JSON.parse(String(options.stdin)) as string[][];
      try {
        new Function('innerWidth', 'innerHeight', check![1]!)(640, 480);
      } catch (error) {
        return agentBrowserJsonResult(
          [{ command: check, success: false, result: null, error: String(error) }],
          1,
        );
      }
      sent.push(input[0]!.join(' '));
      return agentBrowserJsonResult(
        [check, ...input].map((command) => ({ command, success: true, result: {} })),
      );
    };
    await withCommandExecutorOverride(executor, async () => {
      await provider.click(0, 0);
      await provider.click(639, 479);
      for (const attempt of [
        () => provider.click(20, 3100),
        () => provider.click(640, 10),
        () => provider.click(20, -1),
        () => provider.hover!(20, 480),
        () => provider.fill(20, 3100, 'Ada'),
      ]) {
        await assert.rejects(attempt, (error: unknown) => {
          assert.ok(error instanceof AppError);
          assert.equal(error.details?.reason, 'window-check-failed');
          assert.equal(error.details?.dispatched, 'no');
          assert.match(String(error.details?.agentBrowserError), /outside the 640x480 window/);
          return true;
        });
      }
    });
    assert.deepEqual(sent, ['mouse move 0 0', 'mouse move 639 479']);
  });
});

test('agent-browser provider fill selects in the page and never presses a select-all shortcut', async () => {
  await withManagedAgentBrowserProvider({ session: 'web-session' }, async (provider) => {
    const calls: AgentBrowserCall[] = [];

    await withCommandExecutorOverride(recordingExecutor(calls), async () => {
      await provider.fill(11, 22, 'Ada');
      await provider.fill(11, 22, '');
    });

    const sent = calls.map((call) => call.args.slice(0, 2));
    // A key press can reach the host menu when the click misses an editable element (#3987).
    const presses = sent.filter(([command]) => command === 'press').map(([, key]) => key);
    assert.deepEqual(presses, ['Backspace']);
    assert.deepEqual(
      sent.map(([command]) => command),
      ['batch', 'eval', 'batch', 'batch', 'eval', 'press'],
    );
  });
});

test('agent-browser provider fill refuses before typing when the click did not reach an editable field', async () => {
  await withManagedAgentBrowserProvider({ session: 'web-session' }, async (provider) => {
    for (const text of ['x', 'x\n', '']) {
      const calls: AgentBrowserCall[] = [];
      await withCommandExecutorOverride(recordingExecutor(calls, 'not-editable'), async () => {
        await assert.rejects(
          () => provider.fill(11, 22, text),
          (error: unknown) => {
            assert.ok(error instanceof AppError);
            assert.equal(error.code, 'COMMAND_FAILED');
            assert.equal(error.details?.reason, 'text_entry_focus_not_observed');
            // The click already reached the page, so the refusal discloses it.
            assert.equal(error.details?.dispatched, 'unknown');
            assert.equal(error.details?.dispatchedSteps, 4);
            return true;
          },
        );
      });
      assert.deepEqual(
        calls.map((call) => call.args[0]),
        ['batch', 'eval'],
        `no text, Backspace, Enter, or Tab follows a refused fill of ${JSON.stringify(text)}`,
      );
    }
  });
});
