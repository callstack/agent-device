import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createVegaHostStub, isAgentDeviceError } from '../command-host.fixtures.ts';

const VDA = '/sdk/bin/vda';
const SERIAL = '192.168.0.10:5555';

/** A host whose `vda` lists `SERIAL`, and whose open device shell answers each command with `shell`. */
function hostWithVda(
  shell: (command: string) => { stdout?: string; exitCode?: number; closesShell?: boolean },
) {
  return createVegaHostStub({
    respond: (executable, args, command) => {
      if (executable === 'vega' && args[0] === 'which') return { stdout: `${VDA}\n` };
      if (executable === VDA && args[0] === 'devices') {
        return { stdout: `List of devices attached\n${SERIAL}\tdevice\n` };
      }
      if (executable === VDA && args.at(-1) === 'shell') return shell(command ?? '');
      return { exitCode: 1, stderr: `unexpected ${executable} ${args.join(' ')}` };
    },
  });
}

const shellCalls = (stub: ReturnType<typeof hostWithVda>) =>
  stub.commands.filter(({ args }) => args.at(-1) === 'shell');

test('device commands share one open vda shell and read their commands from stdin', async () => {
  const stub = hostWithVda(() => ({ stdout: 'ok' }));

  await stub.toolbox.deviceShell.run(SERIAL, 'inputd-cli touch 1 2');
  await stub.toolbox.deviceShell.run(SERIAL, 'inputd-cli touch 3 4');

  assert.deepEqual(
    shellCalls(stub).map(({ args, command }) => [args.join(' '), command]),
    [
      [`-s ${SERIAL} shell`, 'inputd-cli touch 1 2'],
      [`-s ${SERIAL} shell`, 'inputd-cli touch 3 4'],
    ],
  );
  const listings = stub.commands.filter(({ args }) => args[0] === 'devices');
  assert.equal(listings.length, 1, 'the device was looked up once');
  assert.equal(stub.shellOpens(), 1, 'both commands ran in one open shell');
});

test('the answer is the command output and the exit code the device reported', async () => {
  const stub = hostWithVda(() => ({ stdout: '{"result":true}', exitCode: 3 }));

  const result = await stub.toolbox.deviceShell.run(SERIAL, 'curl ...', { allowFailure: true });

  assert.deepEqual(result, { stdout: '{"result":true}', stderr: '', exitCode: 3 });
});

test('a shell that ended reports the command unanswered, then opens a new shell and looks the device up again', async () => {
  let ends = true;
  const stub = hostWithVda(() => {
    if (!ends) return { stdout: 'ok' };
    ends = false;
    return { closesShell: true };
  });

  const first = await stub.toolbox.deviceShell.run(SERIAL, 'uptime', { allowFailure: true });
  const second = await stub.toolbox.deviceShell.run(SERIAL, 'uptime', { allowFailure: true });

  assert.equal(first.exitCode, 255);
  assert.deepEqual(second, { stdout: 'ok', stderr: '', exitCode: 0 });
  assert.equal(stub.commands.filter(({ args }) => args[0] === 'devices').length, 2);
});

test('a failed text entry refuses without carrying the typed text in its details', async () => {
  const stub = hostWithVda(() => ({ stdout: 'hunter2', exitCode: 1 }));

  await assert.rejects(
    stub.toolbox.deviceShell.run(SERIAL, "inputd-cli send_text 'hunter2'", {
      carriesText: true,
      allowFailure: true,
    }),
    (error: unknown) => {
      assert.ok(isAgentDeviceError(error));
      const reported = JSON.stringify({
        message: error.message,
        details: error.details ?? {},
        cause: String(error.cause ?? ''),
      });
      assert.ok(!reported.includes('hunter2'), `the typed text leaked: ${reported}`);
      assert.equal(error.details?.reason, 'vega-text-entry-failed');
      return true;
    },
  );
});

test('a host without vda refuses every device command before it sends anything', async () => {
  const stub = createVegaHostStub({
    respond: (_executable, args) => (args[0] === 'which' ? { exitCode: 1 } : { exitCode: 0 }),
  });

  for (const options of [{}, { carriesText: true }]) {
    await assert.rejects(
      stub.toolbox.deviceShell.run('VirtualDevice', 'inputd-cli touch 1 2', options),
      (error: unknown) =>
        isAgentDeviceError(error) &&
        error.code === 'TOOL_MISSING' &&
        error.details?.reason === 'vega-vda-not-found' &&
        error.details?.dispatched === 'no',
    );
  }
  assert.deepEqual(
    stub.commands.map(({ args }) => args.join(' ')),
    ['which vda', 'which vda'],
  );
});
