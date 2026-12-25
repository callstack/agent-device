import { test } from 'vitest';
import assert from 'node:assert/strict';
import { AppError } from '@agent-device/kernel/errors';
import { linuxToolchainCheck } from '../doctor.ts';
import { pressLinux } from '../input-actions.ts';
import { ensureInputTool, parseYdotoolVersion } from '../linux-env.ts';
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
  return { stub, provider: createLinuxToolProvider(stub.toolbox) };
}

test('parseYdotoolVersion handles v1 git tags, plain semver, and unreadable text', () => {
  assert.deepEqual(parseYdotoolVersion('v1.0.4-0-g57ba7d0\n'), { version: '1.0.4', major: 1 });
  assert.deepEqual(parseYdotoolVersion('ydotool 0.1.8'), { version: '0.1.8', major: 0 });
  assert.deepEqual(parseYdotoolVersion('1.2'), { version: '1.2', major: 1 });
  assert.equal(parseYdotoolVersion('Unknown command: --version'), undefined);
  assert.equal(parseYdotoolVersion(''), undefined);
});

test('ensureInputTool refuses ydotool below 1.0 before sending any Wayland pointer input', async () => {
  const { stub, provider } = waylandProvider({
    respond: (cmd, args) =>
      cmd === 'ydotool' && args[0] === '--version' ? { stdout: 'ydotool 0.1.8\n' } : {},
  });

  await assert.rejects(
    () => pressLinux(provider, 100, 200),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'TOOL_MISSING');
      assert.match(error.message, /0\.1\.8/);
      assert.match(error.message, /1\.0/);
      return true;
    },
  );
  assert.deepEqual(
    stub.commands.map((c) => [c.executable, c.args]),
    [['ydotool', ['--version']]],
  );
});

test('ensureInputTool accepts supported ydotool >= 1.0 reported by ydotoold', async () => {
  const { stub, provider } = waylandProvider({
    tools: ['ydotool', 'ydotoold'],
    respond: (cmd, args) =>
      cmd === 'ydotoold' && args[0] === '--version' ? { stdout: 'v1.0.4-0-g57ba7d0\n' } : {},
  });

  assert.deepEqual(await ensureInputTool(provider), { tool: 'ydotool', display: 'wayland' });
  assert.deepEqual(
    stub.commands.map((c) => [c.executable, c.args]),
    [
      ['ydotool', ['--version']],
      ['ydotoold', ['--version']],
    ],
  );
});

test('probeYdotoolVersion rejects an old ydotool client even when ydotoold reports >= 1.0', async () => {
  const { provider } = waylandProvider({
    tools: ['ydotool', 'ydotoold', 'wl-paste', 'wl-copy', 'grim', 'python3'],
    respond: (cmd, args) => {
      if (cmd === 'ydotool' && args[0] === '--version') return { stdout: 'ydotool 0.1.8\n' };
      if (cmd === 'ydotoold' && args[0] === '--version') return { stdout: 'v1.0.4\n' };
      return {};
    },
  });

  await assert.rejects(
    () => ensureInputTool(provider),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'TOOL_MISSING');
      assert.match(error.message, /0\.1\.8/);
      return true;
    },
  );
  const check = await linuxToolchainCheck(provider);
  assert.equal(check.status, 'fail');
  assert.equal(check.command, 'ydotool --version');
});

test('probeYdotoolVersion catches probe timeouts or spawn errors and keeps runtime allowed', async () => {
  const { stub, provider } = waylandProvider({
    tools: ['ydotool', 'ydotoold', 'wl-paste', 'wl-copy', 'grim', 'python3'],
    reject: (cmd) => new Error(`${cmd} timed out`),
  });

  assert.deepEqual(await ensureInputTool(provider), { tool: 'ydotool', display: 'wayland' });
  assert.deepEqual(
    stub.commands.map((c) => [c.executable, c.args]),
    [
      ['ydotool', ['--version']],
      ['ydotoold', ['--version']],
    ],
  );
  const check = await linuxToolchainCheck(provider);
  assert.equal(check.status, 'warn');
  assert.equal(check.command, 'ydotool --version');
});

test('ensureInputTool allows Wayland when version cannot be read while doctor warns', async () => {
  const { provider } = waylandProvider({
    respond: () => ({ stdout: 'Unknown command: --version\n', exitCode: 1 }),
  });

  assert.deepEqual(await ensureInputTool(provider), { tool: 'ydotool', display: 'wayland' });
  const check = await linuxToolchainCheck(provider);
  assert.equal(check.status, 'warn');
  assert.equal(check.command, 'ydotool --version');
  assert.match(check.summary, /could not be read/);
  assert.match(check.summary, /1\.0/);
  assert.match(check.summary, /pointer acceleration was not checked/);
});

test('doctor fails on ydotool below 1.0 and names the minimum version', async () => {
  const { provider } = waylandProvider({
    respond: (cmd, args) =>
      cmd === 'ydotool' && args[0] === '--version' ? { stdout: '0.1.8\n' } : {},
  });

  const check = await linuxToolchainCheck(provider);
  assert.equal(check.status, 'fail');
  assert.match(check.summary, /0\.1\.8/);
  assert.match(check.summary, /1\.0/);
});

test('doctor warns when sway reports adaptive pointer acceleration and passes on flat', async () => {
  const adaptive = waylandProvider({
    tools: ['ydotool', 'ydotoold', 'wl-paste', 'wl-copy', 'grim', 'python3', 'swaymsg'],
    respond: (cmd, args) => {
      if (cmd === 'ydotoold' && args[0] === '--version') return { stdout: 'v1.0.4\n' };
      if (cmd === 'swaymsg') {
        return {
          stdout: JSON.stringify([
            {
              identifier: '0:0:ydotoold_virtual_device',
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
  assert.match(warnCheck.summary, /adaptive/);
  assert.match(warnCheck.hint ?? '', /flat/);

  const flat = waylandProvider({
    tools: ['ydotool', 'ydotoold', 'wl-paste', 'wl-copy', 'grim', 'python3', 'swaymsg'],
    respond: (cmd, args) => {
      if (cmd === 'ydotoold' && args[0] === '--version') return { stdout: 'v1.0.4\n' };
      if (cmd === 'swaymsg') {
        return {
          stdout: JSON.stringify([
            {
              identifier: '0:0:ydotoold_virtual_device',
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
  assert.equal(passCheck.command, 'ydotoold --version');
  assert.equal((passCheck.evidence as Record<string, unknown>).pointerAcceleration, 'flat');

  const physicalOnly = waylandProvider({
    tools: ['ydotool', 'ydotoold', 'wl-paste', 'wl-copy', 'grim', 'python3', 'swaymsg'],
    respond: (cmd, args) => {
      if (cmd === 'ydotoold' && args[0] === '--version') return { stdout: 'v1.0.4\n' };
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

test('linuxToolchainCheck threads abort signal into version and swaymsg probes', async () => {
  const controller = new AbortController();
  const { stub, provider } = waylandProvider({
    tools: ['ydotool', 'ydotoold', 'wl-paste', 'wl-copy', 'grim', 'python3', 'swaymsg'],
    respond: (cmd, args) => {
      if (cmd === 'ydotoold' && args[0] === '--version') {
        controller.abort(new Error('cancelled'));
        return { stdout: 'v1.0.4\n' };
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
