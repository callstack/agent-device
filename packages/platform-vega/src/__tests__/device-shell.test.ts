import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createVegaHostStub, isAgentDeviceError } from '../command-host.fixtures.ts';

const VDA = '/sdk/bin/vda';
const SERIAL = '192.168.0.10:5555';

/** A host whose `vda` lists `SERIAL`, and whose device shell answers each command with `shell`. */
function hostWithVda(
  shell: (stdin: string) => { stdout: string; stderr?: string; exitCode?: number },
) {
  return createVegaHostStub({
    respond: (executable, args, stdin) => {
      if (executable === 'vega' && args[0] === 'which') return { stdout: `${VDA}\n` };
      if (executable === VDA && args[0] === 'devices') {
        return { stdout: `List of devices attached\n${SERIAL}\tdevice\n` };
      }
      if (executable === VDA && args.at(-1) === 'shell') return shell(stdin ?? '');
      return { exitCode: 1, stderr: `unexpected ${executable} ${args.join(' ')}` };
    },
  });
}

const marked = (output: string, exitCode: number) =>
  `Welcome to Vega OS\n__AGENT_DEVICE_VEGA_START__\n${output}__AGENT_DEVICE_VEGA_END__ ${exitCode}\n`;

test('a device command is one vda shell call that reads the command from stdin', async () => {
  const stub = hostWithVda(() => ({ stdout: marked('', 0) }));

  await stub.toolbox.deviceShell.run(SERIAL, 'inputd-cli touch 1 2', { timeoutMs: 5_000 });

  const shellCall = stub.commands.at(-1)!;
  assert.equal(shellCall.executable, VDA);
  assert.deepEqual(shellCall.args, ['-s', SERIAL, 'shell']);
  assert.equal(shellCall.timeoutMs, 5_000);
  assert.match(shellCall.stdin ?? '', /^echo __AGENT_DEVICE_VEGA_START__\ninputd-cli touch 1 2 /);
});

test('the answer is the output between the markers and the exit code the device reported', async () => {
  const stub = hostWithVda(() => ({ stdout: marked('{"result":true}\n', 3) }));

  const result = await stub.toolbox.deviceShell.run(SERIAL, 'curl ...', { allowFailure: true });

  assert.deepEqual(result, { stdout: '{"result":true}\n', stderr: '', exitCode: 3 });
});

test('a shell that echoes its input does not take the echoed command for the answer', async () => {
  const stub = hostWithVda((stdin) => ({ stdout: `${stdin}${marked('ok\n', 0)}` }));

  const result = await stub.toolbox.deviceShell.run(SERIAL, 'echo ok');

  assert.equal(result.stdout, 'ok\n');
});

test('a shell that never answered reports the vda failure and looks the device up again', async () => {
  const stub = hostWithVda(() => ({ stdout: '', stderr: 'error: device offline', exitCode: 1 }));

  const first = await stub.toolbox.deviceShell.run(SERIAL, 'true', { allowFailure: true });
  await stub.toolbox.deviceShell.run(SERIAL, 'true', { allowFailure: true });

  assert.deepEqual(first, { stdout: '', stderr: 'error: device offline', exitCode: 255 });
  const listings = stub.commands.filter(({ args }) => args[0] === 'devices');
  assert.equal(listings.length, 2);
});

test('a failed text entry refuses without carrying the typed text in its details', async () => {
  const stub = hostWithVda((stdin) => ({ stdout: `${stdin}${marked('hunter2\n', 1)}` }));

  await assert.rejects(
    stub.toolbox.deviceShell.run(SERIAL, "inputd-cli send_text 'hunter2'", {
      carriesText: true,
      allowFailure: true,
    }),
    (error: unknown) => {
      assert.ok(isAgentDeviceError(error));
      const reported = JSON.stringify(error.details ?? {});
      assert.ok(!reported.includes('hunter2'), `the typed text leaked: ${reported}`);
      assert.equal(error.details?.reason, 'vega-text-entry-failed');
      return true;
    },
  );
});

test('a host without vda runs device commands through the Vega CLI and refuses text first', async () => {
  const stub = createVegaHostStub({
    respond: (_executable, args) =>
      args[0] === 'which' ? { exitCode: 1 } : { stdout: 'done\n', exitCode: 0 },
  });

  const result = await stub.toolbox.deviceShell.run('VirtualDevice', 'inputd-cli touch 1 2');
  assert.equal(result.stdout, 'done\n');
  assert.deepEqual(stub.commands.at(-1)?.args, [
    'device',
    'run-cmd',
    '--device',
    'VirtualDevice',
    '--command',
    'inputd-cli touch 1 2',
  ]);

  const before = stub.commands.length;
  for (const refused of [
    stub.toolbox.deviceShell.requireTextRoute('VirtualDevice'),
    stub.toolbox.deviceShell.run('VirtualDevice', "inputd-cli send_text 'xyz'", {
      carriesText: true,
    }),
  ]) {
    await assert.rejects(
      refused,
      (error: unknown) =>
        isAgentDeviceError(error) &&
        error.code === 'UNSUPPORTED_OPERATION' &&
        error.details?.reason === 'vega-text-needs-vda-shell',
    );
  }
  assert.equal(stub.commands.length, before);
});
