import { test } from 'vitest';
import assert from 'node:assert/strict';
import { createLinuxHostStub, type LinuxHostStub } from '../toolbox.fixtures.ts';
import { createLinuxToolProvider } from '../tool-provider.ts';
import {
  fillLinux,
  longPressLinux,
  pressLinux,
  scrollLinux,
  sendKey,
  swipeLinux,
  typeLinux,
} from '../input-actions.ts';
import type { LinuxToolProvider } from '../tool-provider-types.ts';
import { AppError } from '@agent-device/kernel/errors';

function x11Stub(): LinuxHostStub {
  return createLinuxHostStub({
    env: { PATH: '/usr/bin', XDG_SESSION_TYPE: 'x11' },
    tools: ['xdotool'],
    respond: () => ({}),
  });
}

function waylandStub(): LinuxHostStub {
  return createLinuxHostStub({
    env: { PATH: '/usr/bin', XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0' },
    tools: ['ydotool'],
    respond: () => ({}),
  });
}

function calls(stub: LinuxHostStub): Array<[string, readonly string[]]> {
  return stub.commands.map((c) => [c.executable, c.args]);
}

function providerOf(stub: LinuxHostStub): LinuxToolProvider {
  return createLinuxToolProvider(stub.toolbox);
}

/** Records each sleep between the commands, so a test can assert what the button was held for. */
function recordingSleep(stub: LinuxHostStub): LinuxToolProvider {
  const { runCommand } = providerOf(stub);
  return createLinuxToolProvider(stub.toolbox, {
    sleep: async (milliseconds) => {
      await runCommand('sleep', [String(milliseconds)]);
    },
  });
}

// ── xdotool ──────────────────────────────────────────────────────────────

test('typeLinux omits --delay when delayMs is 0', async () => {
  const stub = x11Stub();
  await typeLinux(providerOf(stub), 'test', 0);

  const typeCall = calls(stub).find(
    ([cmd, args]) => cmd === 'xdotool' && (args as string[]).includes('type'),
  );
  assert.ok(typeCall);
  assert.equal((typeCall[1] as string[]).includes('--delay'), false);
});

// `fill <target> ""` is the clear-field primitive (#2063). Typing zero characters over the
// Ctrl+A selection leaves the old value selected but intact, so the empty fill must delete
// the selection instead.
test('fillLinux deletes the select-all selection for an empty text', async () => {
  const stub = x11Stub();
  await fillLinux(providerOf(stub), 10, 20, '');

  const args = calls(stub).map(([, a]) => a as string[]);
  assert.ok(args.some((a) => a.includes('BackSpace')));
  assert.equal(
    args.some((a) => a.includes('type')),
    false,
  );
});

test('scrollLinux preserves the xdotool repeat count for non-paced scroll', async () => {
  const stub = x11Stub();
  await scrollLinux(providerOf(stub), 'down', { pixels: 75 });

  assert.ok(
    calls(stub).some(
      ([cmd, args]) =>
        cmd === 'xdotool' &&
        (args as string[]).includes('click') &&
        (args as string[]).includes('--repeat') &&
        (args as string[]).includes('5'),
    ),
  );
});

// ── ydotool ──────────────────────────────────────────────────────────────

test('pressLinux uses ydotool mousemove and click on Wayland', async () => {
  const stub = waylandStub();
  await pressLinux(providerOf(stub), 100, 200);

  const args = calls(stub).map(([, a]) => a as string[]);
  assert.ok(args.some((a) => a.includes('mousemove') && a.includes('--absolute')));
  assert.ok(args.some((a) => a.includes('click') && a.includes('0xC0')));
});

test('sendKey uses ydotool with scancodes', async () => {
  const stub = waylandStub();
  await sendKey(providerOf(stub), 'alt+Left', ['56:1', '105:1', '105:0', '56:0']);

  assert.ok(
    calls(stub).some(
      ([cmd, args]) =>
        cmd === 'ydotool' &&
        (args as string[]).includes('key') &&
        (args as string[]).includes('56:1'),
    ),
  );
});

test('typeLinux sends the text to ydotool on stdin, where backslashes stay literal', async () => {
  const stub = waylandStub();
  await typeLinux(providerOf(stub), String.raw`C:\new`);

  assert.deepEqual(calls(stub), [['ydotool', ['type', '--file', '-']]]);
  assert.equal(stub.commands[0]?.stdin, String.raw`C:\new`);
});

test('fillLinux passes its delay to ydotool', async () => {
  const stub = waylandStub();
  await fillLinux(recordingSleep(stub), 10, 20, String.raw`a\b`, 80);

  const typeCall = stub.commands.at(-1);
  assert.deepEqual(typeCall?.args, ['type', '--key-delay', '80', '--file', '-']);
  assert.equal(typeCall?.stdin, String.raw`a\b`);
});

test.each([
  // xdotool waits after every character, ydotool only between the characters of a run.
  ['xdotool', x11Stub, 0],
  ['ydotool', waylandStub, 100],
])('typeLinux keeps the pace across short %s runs', async (_tool, createStub, expectedPause) => {
  const stub = createStub();
  const text = 'añ😀'.repeat(100);
  const pauses: number[] = [];
  await typeLinux(
    createLinuxToolProvider(stub.toolbox, {
      sleep: async (milliseconds) => {
        pauses.push(milliseconds);
      },
    }),
    text,
    100,
    new AbortController().signal,
  );

  const runs = stub.commands.map(({ args, stdin }) => stdin ?? args.at(-1) ?? '');
  assert.equal(runs.join(''), text);
  assert.deepEqual(pauses, Array(runs.length - 1).fill(expectedPause));
  for (const [index, command] of stub.commands.entries()) {
    assert.ok(Array.from(runs[index]!).length * 100 <= 1_000);
    // An aborted signal kills the tool, which can leave a key pressed.
    assert.equal(command.signal, undefined);
  }
});

test('typeLinux allows an xdotool character to outlast the action timeout', async () => {
  const stub = x11Stub();
  await typeLinux(providerOf(stub), 'a', 10_000);

  assert.ok(stub.commands[0]!.timeoutMs! > 10_000);
});

test('longPressLinux holds the left button between ydotool down and up codes', async () => {
  const stub = waylandStub();
  await longPressLinux(recordingSleep(stub), 100, 200, 900);

  assert.deepEqual(calls(stub), [
    ['ydotool', ['mousemove', '--absolute', '-x', '100', '-y', '200']],
    ['ydotool', ['click', '0x40']],
    ['sleep', ['900']],
    ['ydotool', ['click', '0x80']],
  ]);
});

test('swipeLinux drags by a relative move with the left button held on ydotool', async () => {
  const stub = waylandStub();
  await swipeLinux(recordingSleep(stub), 10, 40, 30, 20, 400);

  assert.deepEqual(calls(stub), [
    ['ydotool', ['mousemove', '--absolute', '-x', '10', '-y', '40']],
    ['ydotool', ['click', '0x40']],
    ['ydotool', ['mousemove', '-x', '20', '-y', '-20']],
    ['sleep', ['400']],
    ['ydotool', ['click', '0x80']],
  ]);
});

test('swipeLinux reaches the truncated end of a fractional swipe on ydotool', async () => {
  const stub = waylandStub();
  await swipeLinux(recordingSleep(stub), 10.8, 20.2, 11.2, 19.9);

  assert.deepEqual(calls(stub)[2], ['ydotool', ['mousemove', '-x', '1', '-y', '-1']]);
});

test('scrollLinux uses ydotool mousemove --wheel for vertical scroll', async () => {
  const stub = waylandStub();
  const result = await scrollLinux(providerOf(stub), 'up', { pixels: 80, durationMs: 1 });

  const step = ['ydotool', ['mousemove', '--wheel', '-x', '0', '-y', '1']];
  assert.deepEqual(calls(stub), [step, step]);
  assert.equal(result.durationMs, 1);
});

test.each([
  ['up', '0', '5'],
  ['down', '0', '-5'],
  ['left', '-5', '0'],
  ['right', '5', '0'],
] as const)('scrollLinux %s sends both ydotool wheel axes', async (direction, x, y) => {
  const stub = waylandStub();
  await scrollLinux(providerOf(stub), direction);

  assert.deepEqual(calls(stub), [['ydotool', ['mousemove', '--wheel', '-x', x, '-y', y]]]);
});

test('input synthesis refuses with TOOL_MISSING when the host has no tool for the display', async () => {
  const stub = createLinuxHostStub({
    env: { PATH: '/usr/bin', XDG_SESSION_TYPE: 'x11' },
    tools: [],
  });

  await assert.rejects(
    () => pressLinux(providerOf(stub), 1, 2),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'TOOL_MISSING');
      assert.match(error.message, /xdotool/);
      return true;
    },
  );
  assert.deepEqual(stub.commands, []);
});
