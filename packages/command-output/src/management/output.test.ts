import { describe, expect, test } from 'vitest';
import { dispatchCliOutput } from '../cli-output.ts';
import { doctorCliOutput, managementCliOutputFormatters, openCliOutput } from './output.ts';

/** The open output as the CLI prints it: the formatter, then the response warnings the dispatcher appends. */
async function printOpen(result: Record<string, unknown>) {
  const output = await dispatchCliOutput({
    env: {},
    stderrIsTTY: false,
    name: 'open',
    input: {},
    result,
  });
  return output!;
}
import { withNoColorAsync, bindTestCommandHost } from '@agent-device/test-kit';
import type { AppOpenResult } from '@agent-device/contracts/client';

bindTestCommandHost();

describe('openCliOutput', () => {
  test('reports a successful forward once in text and as a port in JSON', async () => {
    const plain = await openCliOutput({ identifiers: { session: 'metro' }, session: 'metro' });
    const forwarded = await openCliOutput({
      identifiers: { session: 'metro' },
      session: 'metro',
      metroForwardedPort: 8085,
    });
    expect(forwarded.text?.split('\n').filter((line) => line.includes('forwarded'))).toEqual([
      'Metro forwarded from device localhost:8085 to host localhost:8085 until close or disconnect.',
    ]);
    expect(forwarded.data).toMatchObject({ metroForwardedPort: 8085 });
    expect(plain.data).not.toHaveProperty('metroForwardedPort');
    expect(forwarded.stderr).toBeUndefined();
  });
  test('prints session state directory on a second line', async () => {
    const output = await openCliOutput({
      session: 'default',
      sessionStateDir: '/tmp/agent-device/sessions/cwd_123_default',
      identifiers: { session: 'default' },
    });

    expect(output.text).toBe(
      ['Opened: default', 'Session state: /tmp/agent-device/sessions/cwd_123_default'].join('\n'),
    );
    expect(output.data).toMatchObject({
      session: 'default',
      sessionStateDir: '/tmp/agent-device/sessions/cwd_123_default',
    });
  });

  test('names the simulator that open picked from several shut-down ones', async () => {
    const output = await openCliOutput({
      session: 'default',
      device: {
        platform: 'ios',
        target: 'mobile',
        id: 'sim-17',
        name: 'iPhone 17',
        osVersion: '26.5',
        identifiers: { deviceId: 'sim-17', deviceName: 'iPhone 17', udid: 'sim-17' },
      },
      selection: {
        reason: 'newest-bootable-local',
        source: 'local',
        candidateCount: 15,
        bootOccurred: true,
      },
      identifiers: { session: 'default' },
    });

    expect(output.text).toBe('Opened: default\nDevice: iPhone 17 (iOS 26.5, booted automatically)');
  });

  test('leaves the session state directory out of the text a model reads', async () => {
    const output = await openCliOutput(
      {
        session: 'default',
        sessionStateDir: '/tmp/agent-device/sessions/cwd_123_default',
        identifiers: { session: 'default' },
      },
      'model',
    );

    expect(output.text).toBe('Opened: default');
    expect(output.data).toMatchObject({
      sessionStateDir: '/tmp/agent-device/sessions/cwd_123_default',
    });
  });

  test('keeps internal open timing out of public output data', async () => {
    const result: AppOpenResult & { timing: { totalDurationMs: number } } = {
      session: 'default',
      sessionStateDir: '/tmp/agent-device/sessions/cwd_123_default',
      identifiers: { session: 'default' },
      timing: { totalDurationMs: 42 },
    };
    const output = await openCliOutput(result);

    expect(output.data).not.toHaveProperty('timing');
  });

  test('preserves open warnings in JSON data and renders them immediately', async () => {
    const warning =
      'Script publication was aborted by a second successful open; start a fresh session.';
    const output = await printOpen({
      session: 'authoring',
      warnings: [warning],
      identifiers: { session: 'authoring' },
    });

    expect(output.data).toMatchObject({ warnings: [warning] });
    expect(output.text).toBe(`Opened: authoring\nWarning: ${warning}`);
  });

  test('prints a warning with trailing whitespace once', async () => {
    const output = await printOpen({
      session: 'authoring',
      warnings: ['Start a fresh session.  '],
      identifiers: { session: 'authoring' },
    });

    expect(output.text).toBe('Opened: authoring\nWarning: Start a fresh session.  ');
  });

  test('preserves device-selection evidence in the CLI payload', async () => {
    const output = await openCliOutput({
      session: 'selected',
      selection: {
        reason: 'single-booted-local',
        source: 'local',
        candidateCount: 2,
        bootOccurred: false,
      },
      identifiers: { session: 'selected' },
    });

    expect(output.data).toMatchObject({
      selection: {
        reason: 'single-booted-local',
        source: 'local',
        candidateCount: 2,
        bootOccurred: false,
      },
    });
  });

  // #1671 P1: the composed open snapshot must render on default
  // stdout through the PRODUCTION formatter route (the family-registry entry
  // the CLI resolves, not a helper mock), printing the same interactive tree
  // lines `snapshot -i` prints after the open confirmation.
  test('production formatter route renders the composed open snapshot tree on default output', async () => {
    const { formatCliOutput } = await import('../index.ts');
    const { attachRefs } = await import('@agent-device/kernel/snapshot');
    const nodes = attachRefs([
      { index: 0, type: 'Button', label: 'Sign In', depth: 0, hittable: true },
      { index: 1, type: 'TextField', label: 'Email', depth: 0, hittable: true },
    ]);
    const openResult: AppOpenResult = {
      session: 'default',
      sessionStateDir: '/tmp/agent-device/sessions/cwd_123_default',
      appBundleId: 'com.apple.Preferences',
      snapshot: { nodes, truncated: false, backend: 'xctest', refsGeneration: 1 },
      identifiers: { session: 'default' },
    };

    const openOutput = await withNoColorAsync(() =>
      formatCliOutput({
        env: process.env,
        stderrIsTTY: false,
        name: 'open',
        input: {},
        result: openResult,
      }),
    );
    const snapshotOutput = await withNoColorAsync(() =>
      formatCliOutput({
        env: process.env,
        stderrIsTTY: false,
        name: 'snapshot',
        input: { interactiveOnly: true },
        result: { nodes, truncated: false, backend: 'xctest', refsGeneration: 1 },
      }),
    );

    if (!openOutput?.text || !snapshotOutput?.text) {
      throw new Error('production formatter route returned no text output');
    }
    // The tree lines are exactly what `snapshot -i` would print, appended
    // after the open confirmation lines.
    expect(openOutput.text).toBe(
      [
        'Opened: com.apple.Preferences',
        'Session state: /tmp/agent-device/sessions/cwd_123_default',
        snapshotOutput.text,
      ].join('\n'),
    );
    expect(openOutput.text).toContain('Sign In');
    expect(openOutput.text).toContain('Email');
    // --json carries the same presented snapshot payload snapshot -i emits.
    const openJsonSnapshot = (openOutput.data as { snapshot?: unknown }).snapshot;
    expect(openJsonSnapshot).toEqual(snapshotOutput.jsonData ?? snapshotOutput.data);
  });

  test('open prints the top-level and the nested snapshot warnings once each', async () => {
    const { attachRefs } = await import('@agent-device/kernel/snapshot');
    const nodes = attachRefs([{ index: 0, type: 'Button', label: 'Sign In', depth: 0 }]);
    const output = await withNoColorAsync(() =>
      printOpen({
        session: 'default',
        warnings: ['Open warning.'],
        snapshot: { nodes, truncated: false, warnings: ['Snapshot warning.'] },
        identifiers: { session: 'default' },
      }),
    );

    const lines = String(output.text).split('\n');
    expect(lines.filter((line) => line === 'Warning: Open warning.')).toHaveLength(1);
    expect(lines.filter((line) => line === 'Warning: Snapshot warning.')).toHaveLength(1);
    expect(lines.filter((line) => line.includes('warning.'))).toHaveLength(2);
  });

  test('renders the initialSnapshotError warning without a tree when the composed capture failed', async () => {
    const warning =
      'The session is open, but the initial interactive snapshot failed (COMMAND_FAILED: capture failed). Run: agent-device snapshot -i';
    const output = await printOpen({
      session: 'default',
      warnings: [warning],
      initialSnapshotError: {
        code: 'COMMAND_FAILED',
        message: 'capture failed',
        hint: 'Retry with --debug and inspect diagnostics log for details.',
        diagnosticId: 'diag-1',
        logPath: '/tmp/req.ndjson',
        details: { reason: 'runner_unavailable' },
      },
      identifiers: { session: 'default' },
    });

    expect(output.text).toBe(`Opened: default\nWarning: ${warning}`);
    // The FULL error shape survives into public JSON output.
    expect(output.data).toMatchObject({
      initialSnapshotError: {
        code: 'COMMAND_FAILED',
        message: 'capture failed',
        hint: 'Retry with --debug and inspect diagnostics log for details.',
        diagnosticId: 'diag-1',
        logPath: '/tmp/req.ndjson',
        details: { reason: 'runner_unavailable' },
      },
    });
  });
});

describe('artifactsCliOutput', () => {
  test('prints ready artifact URLs and preserves JSON data', () => {
    const output = managementCliOutputFormatters.artifacts({
      env: process.env,
      stderrIsTTY: false,
      input: {},
      result: {
        provider: 'browserstack',
        providerSessionId: 'wd-1',
        status: 'ready',
        cloudArtifacts: [
          {
            provider: 'browserstack',
            providerSessionId: 'wd-1',
            kind: 'video',
            name: 'Session video',
            url: 'https://provider.example/video.mp4',
            availability: 'ready',
          },
        ],
      },
    });

    expect(output.text).toBe('video: Session video ready https://provider.example/video.mp4');
    expect(output.data).toMatchObject({
      cloudArtifacts: [{ url: 'https://provider.example/video.mp4' }],
    });
  });

  test('prints the provider message after ready artifacts', () => {
    const output = managementCliOutputFormatters.artifacts({
      env: process.env,
      stderrIsTTY: false,
      input: {},
      result: {
        provider: 'limrun',
        status: 'ready',
        message: 'Network capture failures: 1 (request-failed 1).',
        cloudArtifacts: [
          {
            provider: 'limrun',
            kind: 'network',
            name: 'Network traffic',
            url: '/tmp/state/network-har/i1.har',
            availability: 'ready',
          },
        ],
      },
    });

    expect(output.text).toBe(
      [
        'network: Network traffic ready /tmp/state/network-har/i1.har',
        'Network capture failures: 1 (request-failed 1).',
      ].join('\n'),
    );
  });

  test('prints exact retry command for pending provider sessions', () => {
    const output = managementCliOutputFormatters.artifacts({
      env: process.env,
      stderrIsTTY: false,
      input: {},
      result: {
        provider: 'aws-device-farm',
        providerSessionId: 'arn:aws:devicefarm:us-west-2:123:session/project/session/00000',
        status: 'pending',
        cloudArtifacts: [],
        message: 'AWS Device Farm artifacts are not ready yet.',
      },
    });

    expect(output.text).toBe(
      [
        'AWS Device Farm artifacts are not ready yet.',
        'Retry: agent-device artifacts arn:aws:devicefarm:us-west-2:123:session/project/session/00000 --provider aws-device-farm --json',
      ].join('\n'),
    );
  });

  test('prints daemon artifact inventory and preserves JSON data', () => {
    const output = managementCliOutputFormatters.artifacts({
      env: process.env,
      stderrIsTTY: false,
      input: {},
      result: {
        source: 'daemon',
        status: 'ready',
        artifacts: [
          {
            id: 'artifact-1',
            artifactType: 'screenshot',
            filename: 'screenshot.png',
            mimeType: 'application/octet-stream',
            sizeBytes: 123,
            createdAt: '2026-07-02T12:00:00.000Z',
            expiresAt: '2026-07-02T12:15:00.000Z',
          },
        ],
      },
    });

    expect(output.text).toBe(
      'screenshot.png (screenshot): application/octet-stream 123 bytes id=artifact-1',
    );
    expect(output.data).toMatchObject({
      source: 'daemon',
      artifacts: [{ id: 'artifact-1', artifactType: 'screenshot', filename: 'screenshot.png' }],
    });
  });
});

describe('doctorCliOutput', () => {
  test('prints passing checks by default using test-style status markers', async () => {
    const output = await withNoColorAsync(() =>
      doctorCliOutput(
        {
          status: 'pass',
          summary: 'No blockers found.',
          checks: [
            {
              id: 'agent-device',
              status: 'pass',
              summary: 'agent-device 0.17.9 using /tmp/agent-device',
            },
            {
              id: 'device',
              status: 'pass',
              summary: 'Selected Pixel (android)',
            },
            {
              id: 'session',
              status: 'info',
              summary: 'No active session named default. Doctor will use the selected device.',
            },
          ],
        },
        process.env,
        undefined,
        false,
      ),
    );

    expect(output.text).toBe(
      [
        'Doctor: pass',
        '✓ agent-device: agent-device 0.17.9 using /tmp/agent-device',
        '✓ device: Selected Pixel (android)',
        '- session: No active session named default. Doctor will use the selected device.',
      ].join('\n'),
    );
  });

  test('keeps warning and failure recovery details under the relevant row', async () => {
    const output = await withNoColorAsync(() =>
      doctorCliOutput(
        {
          status: 'fail',
          checks: [
            {
              id: 'device',
              status: 'fail',
              summary: 'No devices found.',
              command: 'agent-device devices',
            },
            {
              id: 'android-reverse',
              status: 'warn',
              summary: 'Android adb reverse is missing for Metro port 8081.',
              command: 'adb -s emulator-5554 reverse tcp:8081 tcp:8081',
            },
          ],
        },
        process.env,
        undefined,
        false,
      ),
    );

    expect(output.text).toBe(
      [
        'Doctor: fail',
        '⨯ device: No devices found.',
        '  run: agent-device devices',
        '! android-reverse: Android adb reverse is missing for Metro port 8081.',
        '  run: adb -s emulator-5554 reverse tcp:8081 tcp:8081',
      ].join('\n'),
    );
  });

  test('prints only the summary after streamed progress rendered the checks', async () => {
    const output = await withNoColorAsync(async () => {
      const result = {
        status: 'pass',
        summary: 'No blockers found.',
        checks: [
          {
            id: 'device',
            status: 'pass',
            summary: 'Selected Pixel (android)',
          },
        ],
      };
      return await doctorCliOutput(result, process.env, { renderedToStderr: true }, false);
    });

    expect(output.text).toBe(['Doctor: pass', 'No blockers found.'].join('\n'));
  });

  test('keeps the checks when a caller-owned sink consumed the progress events', async () => {
    // An SDK or MCP caller passing its own `RequestProgressSink` writes nothing to
    // this process's stderr, so its progress state stays unrendered and the reader
    // of this output has not seen the checks yet.
    const output = await withNoColorAsync(async () => {
      const result = {
        status: 'pass',
        summary: 'No blockers found.',
        checks: [
          {
            id: 'device',
            status: 'pass',
            summary: 'Selected Pixel (android)',
          },
        ],
      };
      return await doctorCliOutput(result, process.env, { renderedToStderr: false }, false);
    });

    expect(output.text).toBe(['Doctor: pass', '✓ device: Selected Pixel (android)'].join('\n'));
  });
});

describe('devices output', () => {
  test('carries the projected claim owner through JSON data and the text line', async () => {
    const output = await managementCliOutputFormatters.devices({
      env: process.env,
      stderrIsTTY: false,
      input: {},
      result: [
        {
          platform: 'ios',
          appleOs: 'ios',
          target: 'mobile',
          kind: 'simulator',
          id: 'sim-free',
          name: 'Free iPhone',
          booted: true,
          identifiers: { deviceId: 'sim-free', deviceName: 'Free iPhone', udid: 'sim-free' },
        },
        {
          platform: 'ios',
          appleOs: 'ios',
          target: 'mobile',
          kind: 'simulator',
          id: 'sim-claimed',
          name: 'Claimed iPhone',
          booted: true,
          identifiers: {
            deviceId: 'sim-claimed',
            deviceName: 'Claimed iPhone',
            udid: 'sim-claimed',
          },
          claimedBy: { session: 'qa', workspace: '/worktrees/qa' },
        },
      ],
    });

    const devices = (output.data as { devices: Record<string, unknown>[] }).devices;
    expect(devices[0]).not.toHaveProperty('claimedBy');
    expect(devices[1]?.claimedBy).toEqual({ session: 'qa', workspace: '/worktrees/qa' });
    const lines = (output.text ?? '').split('\n');
    expect(lines[0]).not.toContain('claimed by');
    expect(lines[1]).toContain('claimed by session "qa" in /worktrees/qa');
  });

  test('carries the discovered model and OS version through JSON data and the text line', async () => {
    const output = await managementCliOutputFormatters.devices({
      env: process.env,
      stderrIsTTY: false,
      input: {},
      result: [
        {
          platform: 'ios',
          appleOs: 'ios',
          target: 'mobile',
          kind: 'simulator',
          id: 'sim-1',
          name: 'bsky-e2e',
          model: 'iPhone 17 Pro',
          osVersion: '26.5',
          booted: true,
          identifiers: { deviceId: 'sim-1', deviceName: 'bsky-e2e', udid: 'sim-1' },
        },
      ],
    });

    const devices = (output.data as { devices: Record<string, unknown>[] }).devices;
    expect(devices[0]).toMatchObject({ model: 'iPhone 17 Pro', osVersion: '26.5' });
    expect(output.text).toBe(
      'bsky-e2e (ios simulator target=mobile model="iPhone 17 Pro" os=26.5) booted=true',
    );
  });

  test('prints the serial of an app simulator in the text line', async () => {
    const output = await managementCliOutputFormatters.devices({
      env: process.env,
      stderrIsTTY: false,
      input: {},
      result: [
        {
          platform: 'android',
          target: 'mobile',
          kind: 'simulator',
          id: 'apksim:demo',
          name: 'demo',
          booted: false,
          identifiers: { deviceId: 'apksim:demo', deviceName: 'demo', serial: 'apksim:demo' },
          claimedBy: { session: 'qa', workspace: '/worktrees/qa' },
        },
      ],
    });

    expect(output.text).toBe(
      'demo (android simulator target=mobile) booted=false serial=apksim:demo claimed by session "qa" in /worktrees/qa',
    );
  });
});

describe('boot CLI output', () => {
  const boot = (selection: Record<string, unknown>) =>
    managementCliOutputFormatters.boot({
      env: process.env,
      stderrIsTTY: false,
      input: {},
      result: { platform: 'ios', device: 'iPhone 17', id: 'sim-17', booted: true, selection },
    });

  test('names a --pick choice so it never reads as the only match', async () => {
    const output = await boot({
      reason: 'newest-bootable-local',
      source: 'local',
      candidateCount: 3,
      bootOccurred: true,
    });
    expect(output.text).toBe(
      'Boot ready: iPhone 17 (ios), picked by --pick newest from 3 matching devices',
    );
  });

  test('keeps the plain line for any other selection', async () => {
    const output = await boot({
      reason: 'single-bootable-local',
      source: 'local',
      candidateCount: 1,
      bootOccurred: true,
    });
    expect(output.text).toBe('Boot ready: iPhone 17 (ios)');
  });
});
