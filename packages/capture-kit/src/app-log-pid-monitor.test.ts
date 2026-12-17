import { describe, expect, test, vi } from 'vitest';
import type { AppLogBackgroundProcess } from '@agent-device/contracts/app-log-runtime';
import { AppError } from '@agent-device/kernel/errors';
import { monitorPidScopedProcess } from './app-log-pid-monitor.ts';
import { controlledSleeps, processFixture } from './app-log-pid-process.fixtures.ts';

describe('PID-scoped app-log monitor', () => {
  test('rotates a live stream when the app PID changes', async () => {
    const first = processFixture(
      Promise.withResolvers<{ stdout: string; stderr: string; exitCode: number }>(),
    );
    const second = processFixture(
      Promise.withResolvers<{ stdout: string; stderr: string; exitCode: number }>(),
    );
    const sleeps = controlledSleeps();
    const resolvePid = vi.fn(async () => '456');
    const startProcess = vi.fn(async () => second.process);
    let stopped = false;
    let active: AppLogBackgroundProcess | undefined;
    const monitor = monitorPidScopedProcess({
      initialProcess: { pid: '123', process: first.process },
      stopped: () => stopped,
      setActive: (process) => {
        active = process;
      },
      setState: vi.fn(),
      resolvePid,
      startProcess,
      sleep: sleeps.sleep,
    });

    await vi.waitFor(() => expect(sleeps.pending()).toBe(1));
    sleeps.releaseNext();
    await vi.waitFor(() => expect(first.terminate).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(sleeps.pending()).toBe(1));
    sleeps.releaseNext();
    await vi.waitFor(() => expect(startProcess).toHaveBeenCalledWith('456'));
    await vi.waitFor(() => expect(sleeps.pending()).toBe(1));

    stopped = true;
    await active?.terminate();
    await expect(monitor).resolves.toBeUndefined();
    expect(resolvePid).toHaveBeenCalledTimes(2);
    expect(first.dispose).toHaveBeenCalledOnce();
    expect(second.terminate).toHaveBeenCalledOnce();
    expect(second.dispose).toHaveBeenCalledOnce();
  });

  test('retries a failed poll but ends the stream when its owner cannot reach the device', async () => {
    const live = processFixture(
      Promise.withResolvers<{ stdout: string; stderr: string; exitCode: number }>(),
    );
    const sleeps = controlledSleeps();
    const lost = new AppError('COMMAND_FAILED', 'lease gone', { reason: 'owner-unavailable' });
    const resolvePid = vi
      .fn()
      .mockRejectedValueOnce(new Error('pidof timed out'))
      .mockRejectedValueOnce(lost);
    const monitor = monitorPidScopedProcess({
      initialProcess: { pid: '123', process: live.process },
      stopped: () => false,
      setActive: vi.fn(),
      setState: vi.fn(),
      resolvePid,
      startProcess: vi.fn(),
      sleep: sleeps.sleep,
    });

    await vi.waitFor(() => expect(sleeps.pending()).toBe(1));
    sleeps.releaseNext();
    await vi.waitFor(() => expect(sleeps.pending()).toBe(1));
    sleeps.releaseNext();
    await expect(monitor).rejects.toBe(lost);
    expect(resolvePid).toHaveBeenCalledTimes(2);
    expect(live.terminate).toHaveBeenCalledOnce();
    expect(live.dispose).toHaveBeenCalledOnce();
  });
});
