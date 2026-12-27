import assert from 'node:assert/strict';
import { test } from 'vitest';
import { callVegaToolkit } from '../automation-toolkit.ts';
import { withVegaToolProvider } from '../tool-provider.ts';
import { createVegaToolProviderStub, isAgentDeviceError } from '../command-host.fixtures.ts';

const DEVICE = { id: 'VirtualDevice' };

function answering(reply: unknown, exitCode = 0) {
  return withVegaToolProvider(
    createVegaToolProviderStub({
      isAvailable: async () => true,
      run: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      runOnDevice: async () => ({
        exitCode,
        stdout: typeof reply === 'string' ? reply : JSON.stringify(reply),
        stderr: '',
      }),
    }),
    () => callVegaToolkit(DEVICE, 'click', { id: 7 }),
  );
}

test('a toolkit reply is answered by its result', async () => {
  assert.equal(await answering({ jsonrpc: '2.0', id: 1, result: true }), true);
});

test('a result of null is an answer, not a missing one: a stale element id answers getAttributes so', async () => {
  assert.equal(await answering({ jsonrpc: '2.0', id: 1, result: null }), null);
});

test('a zero result is an answer, not a missing one: an unmatched find answers so', async () => {
  assert.equal(await answering({ jsonrpc: '2.0', id: 1, result: 0 }), 0);
});

test('a refused call reports the message the toolkit itself gave', async () => {
  await assert.rejects(
    answering({ id: 1, error: { code: -32601, message: 'METHOD_NOT_FOUND: nope' } }),
    (error: unknown) =>
      isAgentDeviceError(error) &&
      error.message.includes('refused click') &&
      error.details?.reason === 'METHOD_NOT_FOUND: nope',
  );
});

test('an error member that is null is not a refusal and does not throw a raw TypeError', async () => {
  assert.equal(await answering({ jsonrpc: '2.0', id: 1, error: null, result: false }), false);
});

test('a reply with neither result nor error refuses rather than answering undefined', async () => {
  await assert.rejects(
    answering({ jsonrpc: '2.0', id: 1 }),
    (error: unknown) =>
      isAgentDeviceError(error) &&
      error.code === 'COMMAND_FAILED' &&
      /neither a result nor an error/.test(error.message),
  );
});

test('a reply that is not JSON refuses without quoting the device output back', async () => {
  const leaked = '<html>500 Internal Server Error {"partial":"secret-page-source"}</html>';
  await assert.rejects(answering(leaked), (error: unknown) => {
    if (!isAgentDeviceError(error)) return false;
    const reported = JSON.stringify({
      message: error.message,
      details: error.details,
      cause: String(error.cause ?? ''),
    });
    return (
      !reported.includes('secret-page-source') && !reported.includes('500 Internal Server Error')
    );
  });
});

test('a device command that failed is reported before its reply is read', async () => {
  await assert.rejects(
    answering({ result: true }, 1),
    /The Vega Automation Toolkit failed to click/,
  );
});
