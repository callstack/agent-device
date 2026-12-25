import { test } from 'vitest';
import assert from 'node:assert/strict';
import { AppError } from '@agent-device/kernel/errors';
import { linuxToolchainCheck } from '../doctor.ts';
import { fillLinux, pressLinux } from '../input-actions.ts';
import { ensureInputTool, probeYdotoolCapability } from '../linux-env.ts';
import { createLinuxToolProvider } from '../tool-provider.ts';
import { createLinuxHostStub } from '../toolbox.fixtures.ts';

function waylandProvider(input: {
  tools?: readonly string[];
  respond?: (
    cmd: string,
    args: readonly string[],
  ) => {
    stdout?: string;
    stderr?: string;
    exitCode?: number;
  };
  reject?: (cmd: string, args: readonly string[]) => Error;
}) {
  const stub = createLinuxHostStub({
    env: { PATH: '/usr/bin', XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0' },
    tools: input.tools ?? ['ydotool', 'wl-paste', 'wl-copy', 'grim', 'python3'],
    ...(input.reject ? { reject: input.reject } : {}),
    respond: input.respond ?? (() => ({})),
  });
  return { stub, provider: createLinuxToolProvider(stub.toolbox, { sleep: async () => {} }) };
}

const YDOTOOL_0_1_8_HELP =
  'Usage: ydotool <cmd> <args>\nAvailable commands:\n  type\n  recorder\n  mousemove\n  key\n  click\n';

test('pressLinux refuses ydotool 0.1.8 (help exits 1) before sending input and never runs ydotoold', async () => {
  const { stub, provider } = waylandProvider({
    tools: ['ydotool', 'ydotoold', 'wl-paste', 'wl-copy', 'grim', 'python3'],
    respond: (cmd, args) => {
      if (cmd === 'ydotool' && args[0] === 'help') {
        return { stderr: YDOTOOL_0_1_8_HELP, exitCode: 1 };
      }
      if (cmd === 'ydotool' && args[0] === '--version') {
        return {
          stderr: "ydotool: Unknown tool: --version\nRun 'ydotool help' if you want a tools list\n",
          exitCode: 1,
        };
      }
      return {};
    },
  });

  await assert.rejects(
    () => pressLinux(provider, 100, 200),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'TOOL_MISSING');
      assert.match(error.message, /1\.0/);
      return true;
    },
  );
  assert.deepEqual(
    stub.commands.map((c) => [c.executable, c.args]),
    [['ydotool', ['help']]],
  );
});

test('probeYdotoolCapability treats only exit 0 as supported and never executes ydotoold', async () => {
  const supported = waylandProvider({
    tools: ['ydotool', 'ydotoold'],
    respond: (cmd, args) => (cmd === 'ydotool' && args[0] === 'help' ? { exitCode: 0 } : {}),
  });
  assert.equal(await probeYdotoolCapability(supported.provider), 'supported');
  assert.deepEqual(await ensureInputTool(supported.provider), {
    tool: 'ydotool',
    display: 'wayland',
  });
  assert.equal(
    supported.stub.commands.some((c) => c.executable === 'ydotoold'),
    false,
  );

  // Pre-1.0 releases exit 1 (0.1.8/0.1.9/0.2.0) or can terminate with a signal (0.2.0).
  for (const exitCode of [1, 2, 139, -1]) {
    const unsupported = waylandProvider({
      tools: ['ydotool', 'ydotoold'],
      respond: (cmd, args) => (cmd === 'ydotool' && args[0] === 'help' ? { exitCode } : {}),
    });
    assert.equal(await probeYdotoolCapability(unsupported.provider), 'unsupported');
    assert.equal(
      unsupported.stub.commands.some((c) => c.executable === 'ydotoold'),
      false,
    );
  }
});

test('probeYdotoolCapability returns unreadable on timeout or spawn error and keeps runtime allowed', async () => {
  const { stub, provider } = waylandProvider({
    tools: ['ydotool', 'ydotoold', 'wl-paste', 'wl-copy', 'grim', 'python3'],
    reject: (cmd) => new Error(`${cmd} timed out`),
  });

  assert.equal(await probeYdotoolCapability(provider), 'unreadable');
  assert.deepEqual(await ensureInputTool(provider), { tool: 'ydotool', display: 'wayland' });
  assert.equal(
    stub.commands.every((c) => c.executable === 'ydotool' && c.args[0] === 'help'),
    true,
  );
  const check = await linuxToolchainCheck(provider);
  assert.equal(check.status, 'warn');
  assert.equal(check.command, 'ydotool help');
  assert.match(check.summary, /capability probe could not run/);
  assert.match(check.summary, /pointer acceleration was not checked/);
});

test('pressLinux and fillLinux resolve ydotool capability once per public action', async () => {
  const press = waylandProvider({
    tools: ['ydotool', 'ydotoold'],
    respond: (cmd, args) => (cmd === 'ydotool' && args[0] === 'help' ? { exitCode: 0 } : {}),
  });
  await pressLinux(press.provider, 10, 20);
  assert.deepEqual(
    press.stub.commands.map((c) => [c.executable, c.args]),
    [
      ['ydotool', ['help']],
      ['ydotool', ['mousemove', '--absolute', '-x', '10', '-y', '20']],
      ['ydotool', ['click', '0xC0']],
    ],
  );

  const fill = waylandProvider({
    tools: ['ydotool', 'ydotoold'],
    respond: (cmd, args) => (cmd === 'ydotool' && args[0] === 'help' ? { exitCode: 0 } : {}),
  });
  await fillLinux(fill.provider, 10, 20, 'hello');
  assert.equal(
    fill.stub.commands.filter((c) => c.executable === 'ydotool' && c.args[0] === 'help').length,
    1,
  );
});

test('doctor fails on pre-1.0 ydotool help exit code and never executes ydotoold', async () => {
  const { stub, provider } = waylandProvider({
    tools: ['ydotool', 'ydotoold', 'wl-paste', 'wl-copy', 'grim', 'python3'],
    respond: (cmd, args) =>
      cmd === 'ydotool' && args[0] === 'help' ? { stderr: YDOTOOL_0_1_8_HELP, exitCode: 1 } : {},
  });

  const check = await linuxToolchainCheck(provider);
  assert.equal(check.status, 'fail');
  assert.equal(check.command, 'ydotool help');
  assert.match(check.summary, /1\.0/);
  assert.equal(
    stub.commands.some((c) => c.executable === 'ydotoold'),
    false,
  );
});

test('doctor warns with the exact Sway identifier on adaptive acceleration and passes on flat', async () => {
  const adaptive = waylandProvider({
    tools: ['ydotool', 'ydotoold', 'wl-paste', 'wl-copy', 'grim', 'python3', 'swaymsg'],
    respond: (cmd, args) => {
      if (cmd === 'ydotool' && args[0] === 'help') return { exitCode: 0 };
      if (cmd === 'swaymsg') {
        return {
          stdout: JSON.stringify([
            {
              identifier: '9011:26214:ydotoold_virtual_device',
              name: 'ydotoold virtual device',
              type: 'pointer',
              libinput: { accel_profile: 'adaptive' },
            },
          ]),
        };
      }
      return {};
    },
  });
  const warnCheck = await linuxToolchainCheck(adaptive.provider);
  assert.equal(warnCheck.status, 'warn');
  assert.equal(warnCheck.command, 'ydotool help');
  assert.match(warnCheck.summary, /9011:26214:ydotoold_virtual_device/);
  assert.match(
    warnCheck.hint ?? '',
    /input "9011:26214:ydotoold_virtual_device" accel_profile flat/,
  );

  const flat = waylandProvider({
    tools: ['ydotool', 'ydotoold', 'wl-paste', 'wl-copy', 'grim', 'python3', 'swaymsg'],
    respond: (cmd, args) => {
      if (cmd === 'ydotool' && args[0] === 'help') return { exitCode: 0 };
      if (cmd === 'swaymsg') {
        return {
          stdout: JSON.stringify([
            {
              identifier: '9011:26214:ydotoold_virtual_device',
              name: 'ydotoold virtual device',
              type: 'pointer',
              libinput: { accel_profile: 'flat' },
            },
          ]),
        };
      }
      return {};
    },
  });
  const passCheck = await linuxToolchainCheck(flat.provider);
  assert.equal(passCheck.status, 'pass');
  assert.equal(passCheck.command, 'ydotool help');
  assert.equal((passCheck.evidence as Record<string, unknown>).pointerAcceleration, 'flat');

  const physicalOnly = waylandProvider({
    tools: ['ydotool', 'ydotoold', 'wl-paste', 'wl-copy', 'grim', 'python3', 'swaymsg'],
    respond: (cmd, args) => {
      if (cmd === 'ydotool' && args[0] === 'help') return { exitCode: 0 };
      if (cmd === 'swaymsg') {
        return {
          stdout: JSON.stringify([
            {
              identifier: '1234:5678:USB_Mouse',
              name: 'USB Mouse',
              type: 'pointer',
              libinput: { accel_profile: 'adaptive' },
            },
          ]),
        };
      }
      return {};
    },
  });
  const unchecked = await linuxToolchainCheck(physicalOnly.provider);
  assert.equal(unchecked.status, 'pass');
  assert.equal((unchecked.evidence as Record<string, unknown>).pointerAcceleration, 'unchecked');
  assert.match(unchecked.summary, /pointer acceleration was not checked/);
});

test('linuxToolchainCheck threads abort signal into ydotool help and swaymsg probes', async () => {
  const controller = new AbortController();
  const { stub, provider } = waylandProvider({
    tools: ['ydotool', 'ydotoold', 'wl-paste', 'wl-copy', 'grim', 'python3', 'swaymsg'],
    respond: (cmd, args) => {
      if (cmd === 'ydotool' && args[0] === 'help') {
        controller.abort(new Error('cancelled'));
        return { exitCode: 0 };
      }
      return {};
    },
  });

  await assert.rejects(
    () => linuxToolchainCheck(provider, controller.signal),
    (error: unknown) => error === controller.signal.reason,
  );
  assert.equal(
    stub.commands.every((command) => command.signal === controller.signal),
    true,
  );
  assert.equal(
    stub.commands.some((command) => command.executable === 'swaymsg'),
    false,
  );
});

test('X11 sessions do not probe ydotool or swaymsg', async () => {
  const stub = createLinuxHostStub({
    env: { PATH: '/usr/bin', XDG_SESSION_TYPE: 'x11' },
    tools: ['xdotool', 'xclip', 'scrot', 'python3'],
    respond: () => ({}),
  });
  const provider = createLinuxToolProvider(stub.toolbox);

  assert.deepEqual(await ensureInputTool(provider), { tool: 'xdotool', display: 'x11' });
  const check = await linuxToolchainCheck(provider);
  assert.equal(check.status, 'pass');
  assert.equal(stub.commands.length, 0);
});
