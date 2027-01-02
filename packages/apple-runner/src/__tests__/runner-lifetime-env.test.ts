import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { runnerLifetimeEnv } from '../runner-artifact-env.ts';
import { appleRunnerTestHost } from '../test-host.ts';

const key = 'AGENT_DEVICE_RUNNER_MAX_LIFETIME_SECONDS';

test.each([
  ['0', '0'],
  ['60', '60'],
  ['+00030', '30'],
  ['4294967295', '4294967295'],
])('runner lifetime %s is forwarded as %s', (raw, expected) => {
  const diagnostic = vi.fn();
  appleRunnerTestHost.update({
    hostEnvironment: () => ({ env: { [key]: raw }, cwd: '/tmp' }),
    emitDiagnostic: diagnostic,
  });
  assert.deepEqual(runnerLifetimeEnv(), { [key]: expected });
  assert.equal(diagnostic.mock.calls.length, 0);
});

test.each(['', '30d', '1.5', '-1', 'NaN', 'Infinity', '1e2', '0x20', '4294967296', '30\n'])(
  'invalid lifetime %j reports a warning and uses the default',
  (raw) => {
    const diagnostic = vi.fn();
    appleRunnerTestHost.update({
      hostEnvironment: () => ({ env: { [key]: raw }, cwd: '/tmp' }),
      emitDiagnostic: diagnostic,
    });
    assert.deepEqual(runnerLifetimeEnv(), { [key]: '86400' });
    assert.deepEqual(diagnostic.mock.calls, [
      [
        {
          level: 'warn',
          phase: 'runner_lifetime_invalid',
          data: { variable: key, reason: 'expected_uint32_seconds', defaultSeconds: 86400 },
        },
      ],
    ]);
  },
);

test('unset lifetime leaves the runner default without warning', () => {
  const diagnostic = vi.fn();
  appleRunnerTestHost.update({
    hostEnvironment: () => ({ env: {}, cwd: '/tmp' }),
    emitDiagnostic: diagnostic,
  });
  assert.deepEqual(runnerLifetimeEnv(), {});
  assert.equal(diagnostic.mock.calls.length, 0);
});
