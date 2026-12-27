import { test } from 'vitest';
import assert from 'node:assert/strict';
import { createTestHostEnvironment } from '@agent-device/test-kit';
import { runReactDevtools } from './index.ts';

const options = {
  stateDir: '/tmp/agent-device-state',
  session: 'default',
  host: createTestHostEnvironment(),
};

test('unknown react-devtools commands are invalid arguments that list the commands', async () => {
  await assert.rejects(
    runReactDevtools(['get', 'tree'], options),
    (error: { code: string; message: string; details: { hint: string } }) => {
      assert.equal(error.code, 'INVALID_ARGS');
      assert.equal(error.message, 'Unknown react-devtools command: get.');
      assert.match(error.details.hint, /react-devtools tree, find, inspect, errors, or profile/);
      return true;
    },
  );
});

test('react-devtools profile routes to the built-in profiler', async () => {
  await assert.rejects(
    runReactDevtools(['profile', 'export', 'out.json'], options),
    /Unknown react-devtools profile command: export/,
  );
});

test('react-devtools inspection commands route to the component inspector', async () => {
  await assert.rejects(
    runReactDevtools(['inspect'], options),
    /react-devtools inspect <@ref\|Name> needs an argument/,
  );
});
