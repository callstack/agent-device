import fs from 'node:fs';
import path from 'node:path';
import { createTestHostEnvironment, mkdtempForTestSync } from '@agent-device/test-kit';
import { withCommandExecutorOverride } from '@agent-device/host-kit/command';
import {
  registerRequestAbort,
  clearRequestAbortRegistration,
} from '@agent-device/host-kit/request';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import { expect, test, vi } from 'vitest';
import { withTestDeviceInventory } from '@agent-device/device-selection/inventory-gateways-fixtures';
import { handleDoctorCommand } from './session-doctor.ts';
import { hostDiagnosticsFixture } from '../../__tests__/support/host-diagnostics-fixture.ts';
import { daemonPlatformServicesFixture } from '../../__tests__/support/platform-services-fixture.ts';
import { installProviderDeviceAdmission } from '../../core/provider-device-admission.ts';
import { makeSessionStore } from '../../__tests__/support/store-factory.ts';
import {
  agentDeviceCheck,
  probeFirstPathInstall,
  type PathInstall,
} from './session-doctor-version-drift.ts';

vi.mock('./session-doctor-metro.ts', () => ({
  probeMetro: vi.fn(async () => ({ id: 'metro', status: 'pass', summary: 'mocked' })),
}));

const hostDiagnostics = hostDiagnosticsFixture();

function install(version: string | null): PathInstall {
  return { path: `/opt/bin/agent-device-${version ?? 'unreadable'}`, version };
}

test('the existing agent-device check warns when the first PATH install differs', () => {
  const result = agentDeviceCheck('0.21.42-dev', '/state', install('0.21.36'));

  expect(result).toMatchObject({
    id: 'agent-device',
    status: 'warn',
    summary: "agent-device 0.21.42-dev using /state; PATH's agent-device is 0.21.36.",
  });
  expect(result.hint).toContain('one agent-device build per project');
  expect(result.evidence).toMatchObject({
    version: '0.21.42-dev',
    stateDir: '/state',
    pathInstall: { path: install('0.21.36').path, version: '0.21.36' },
  });
});

test('the check passes when the first PATH install matches or is unreadable', () => {
  expect(agentDeviceCheck('1.0.0', '/state', install('1.0.0'))).toMatchObject({
    id: 'agent-device',
    status: 'pass',
    summary: 'agent-device 1.0.0 using /state',
  });
  expect(agentDeviceCheck('1.0.0', '/state', install(null))).toMatchObject({
    status: 'pass',
    summary: 'agent-device 1.0.0 using /state',
  });
  expect(agentDeviceCheck('1.0.0', '/state', null)).toMatchObject({ status: 'pass' });
});

async function runDoctorWithInstallPath(params: {
  installDirs: string[];
  versions: string[];
  requestId?: string;
  onProbe?: (signal: AbortSignal | undefined) => void;
}): Promise<{ response: DaemonResponse | null; probes: string[] }> {
  const probes: string[] = [];
  const binaries = params.installDirs.map((dir) => path.join(dir, 'agent-device'));
  for (const binary of binaries) {
    fs.writeFileSync(binary, '#!/bin/sh\n');
    fs.chmodSync(binary, 0o755);
  }
  const response = await withCommandExecutorOverride(
    (command, args, options) => {
      if (args[0] !== '--version') return undefined;
      const index = binaries.indexOf(command);
      if (index === -1) return undefined;
      probes.push(command);
      params.onProbe?.(options.signal);
      return Promise.resolve({ stdout: `${params.versions[index]}\n`, stderr: '', exitCode: 0 });
    },
    async () =>
      await withTestDeviceInventory(
        {},
        async () =>
          await handleDoctorCommand({
            host: createTestHostEnvironment({
              env: { PATH: params.installDirs.join(path.delimiter) },
            }),
            req: {
              token: 't',
              session: 'default',
              command: 'doctor',
              positionals: [],
              flags: {},
              meta: { requestId: params.requestId },
            },
            sessionName: 'default',
            sessionStore: makeSessionStore('agent-device-doctor-drift-'),
            hostDiagnostics,
            platformServices: daemonPlatformServicesFixture(),
          }),
      ),
  );
  return { response, probes };
}

function readCheck(response: DaemonResponse | null, id: string): Record<string, unknown> | null {
  if (!response?.ok) return null;
  const checks = (response.data as { checks?: Array<Record<string, unknown>> }).checks ?? [];
  return checks.find((check) => check.id === id) ?? null;
}

test('doctor warns in the agent-device check when the first PATH install differs', async () => {
  installProviderDeviceAdmission({ isActive: () => false });
  const installDir = mkdtempForTestSync('agent-device-doctor-drift-install-');

  try {
    const { response, probes } = await runDoctorWithInstallPath({
      installDirs: [installDir],
      versions: ['9.9.9'],
    });

    expect(response?.ok).toBe(true);
    expect(probes).toHaveLength(1);
    const check = readCheck(response, 'agent-device');
    expect(check?.status).toBe('warn');
    expect(String(check?.summary)).toContain("PATH's agent-device is 9.9.9");
    expect(readCheck(response, 'install-drift')).toBeNull();
  } finally {
    fs.rmSync(installDir, { recursive: true, force: true });
  }
});

test('doctor probes only the first PATH hit and reports its version', async () => {
  installProviderDeviceAdmission({ isActive: () => false });
  const first = mkdtempForTestSync('agent-device-doctor-drift-first-');
  const second = mkdtempForTestSync('agent-device-doctor-drift-second-');

  try {
    const { response, probes } = await runDoctorWithInstallPath({
      installDirs: [first, second],
      versions: ['9.9.9', '8.8.8'],
    });

    expect(response?.ok).toBe(true);
    expect(probes).toEqual([path.join(first, 'agent-device')]);
    const check = readCheck(response, 'agent-device');
    expect(check?.status).toBe('warn');
    expect(String(check?.summary)).toContain("PATH's agent-device is 9.9.9");
  } finally {
    fs.rmSync(first, { recursive: true, force: true });
    fs.rmSync(second, { recursive: true, force: true });
  }
});

test('remote doctor does not probe the local PATH', async () => {
  installProviderDeviceAdmission({ isActive: () => false });
  const installDir = mkdtempForTestSync('agent-device-doctor-drift-remote-');
  const binary = path.join(installDir, 'agent-device');
  fs.writeFileSync(binary, '#!/bin/sh\n');
  fs.chmodSync(binary, 0o755);
  let probes = 0;

  try {
    const response = await withCommandExecutorOverride(
      (command, args) => {
        if (command === binary && args[0] === '--version') {
          probes += 1;
          return Promise.resolve({ stdout: '9.9.9\n', stderr: '', exitCode: 0 });
        }
        return undefined;
      },
      async () =>
        await handleDoctorCommand({
          host: createTestHostEnvironment({ env: { PATH: installDir } }),
          req: {
            token: 't',
            session: 'default',
            command: 'doctor',
            positionals: [],
            flags: { remote: true },
          },
          sessionName: 'default',
          sessionStore: makeSessionStore('agent-device-doctor-drift-remote-'),
          hostDiagnostics,
          platformServices: daemonPlatformServicesFixture(),
        }),
    );

    expect(response?.ok).toBe(true);
    expect(probes).toBe(0);
  } finally {
    fs.rmSync(installDir, { recursive: true, force: true });
  }
});

test('probeFirstPathInstall returns the first executable and skips missing directories', async () => {
  const first = mkdtempForTestSync('agent-device-doctor-drift-probe-');
  const binary = path.join(first, 'agent-device');
  fs.writeFileSync(binary, '#!/bin/sh\n');
  fs.chmodSync(binary, 0o755);

  try {
    const result = await probeFirstPathInstall({
      PATH: [path.join(first, 'missing'), first].join(path.delimiter),
    });
    expect(result).toEqual({ path: binary, version: null });
  } finally {
    fs.rmSync(first, { recursive: true, force: true });
  }
});

test('expiry during PATH lookup stops the probe without reporting device failures', async () => {
  installProviderDeviceAdmission({ isActive: () => false });
  const dir = mkdtempForTestSync('agent-device-doctor-path-deadline-');
  const requestId = 'doctor-path-deadline';
  vi.useFakeTimers();
  const registration = registerRequestAbort(requestId, undefined, {
    resultDeadlineMs: Date.now() + 100,
  });
  let probeSignal: AbortSignal | undefined;
  try {
    const { response } = await runDoctorWithInstallPath({
      requestId,
      installDirs: [dir],
      versions: ['9.9.9'],
      onProbe(signal) {
        probeSignal = signal;
        vi.advanceTimersByTime(100);
      },
    });
    expect(probeSignal?.aborted).toBe(true);
    expect(readCheck(response, 'agent-device')).toMatchObject({
      status: 'warn',
      summary: expect.stringContaining('PATH'),
    });
    expect(readCheck(response, 'device')).toBeNull();
  } finally {
    vi.useRealTimers();
    clearRequestAbortRegistration(registration);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
