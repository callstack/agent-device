import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { resolveCliOptions } from './resolve-cli-options.ts';

/**
 * Points `~` at an empty directory so a developer's own ~/.agent-device/config.json cannot add
 * defaults to what a test asserts, and keeps PATH so the rest of resolution behaves.
 */
function isolatedEnv(env: Record<string, string>): Record<string, string> {
  const home = mkdtempForTestSync('agent-device-cli-env-');
  return { HOME: home, USERPROFILE: home, PATH: process.env.PATH ?? '', ...env };
}

test('a frame rate from the environment is not a flag the caller typed', () => {
  // `record stop` reads no recording option. A default it ignores must not become a refusal, or
  // AGENT_DEVICE_FPS in a CI shell would break every `record stop`.
  const parsed = resolveCliOptions(['record', 'stop'], {
    cwd: process.cwd(),
    env: isolatedEnv({ AGENT_DEVICE_FPS: '30' }),
  });

  assert.equal(parsed.flags.fps, 30);
  assert.deepEqual(
    parsed.providedFlags.map((entry) => entry.key),
    [],
  );
});

test('a frame rate the caller typed stays a typed flag', () => {
  const parsed = resolveCliOptions(['record', 'start', './capture.mp4', '--fps', '30'], {
    cwd: process.cwd(),
    env: isolatedEnv({}),
  });

  assert.deepEqual(
    parsed.providedFlags.map((entry) => entry.key),
    ['fps'],
  );
});

// #3179: settings consumes --app only when this invocation typed it. A mutation that silently
// landed on AGENT_DEVICE_TARGET_APP would change permissions for an app the caller never named,
// while `doctor --app` (and its env default) still reads a configured default app by design.
test('an app from the environment never reaches a settings mutation', () => {
  const parsed = resolveCliOptions(['settings', 'permission', 'grant', 'camera'], {
    cwd: process.cwd(),
    env: isolatedEnv({ AGENT_DEVICE_TARGET_APP: 'com.example.configured' }),
  });

  assert.equal(parsed.flags.targetApp, undefined);
  assert.deepEqual(
    parsed.providedFlags.map((entry) => entry.key),
    [],
  );
});

test('a typed --app still reaches a settings mutation', () => {
  const parsed = resolveCliOptions(
    ['settings', 'permission', 'grant', 'camera', '--app', 'com.example.typed'],
    {
      cwd: process.cwd(),
      env: isolatedEnv({ AGENT_DEVICE_TARGET_APP: 'com.example.configured' }),
    },
  );

  assert.equal(parsed.flags.targetApp, 'com.example.typed');
});

test('the same env default keeps filling doctor, which reads a configured app without a mutation', () => {
  const parsed = resolveCliOptions(['doctor'], {
    cwd: process.cwd(),
    env: isolatedEnv({ AGENT_DEVICE_TARGET_APP: 'com.example.configured' }),
  });

  assert.equal(parsed.flags.targetApp, 'com.example.configured');
});

// auth login keeps a stored session unless --force is typed. A config or env default must not make
// a CI caller with a valid session fall into an interactive login.
test('auth login takes --force only from the command line', () => {
  const configPath = `${mkdtempForTestSync('agent-device-cli-config-')}/config.json`;
  fs.writeFileSync(configPath, JSON.stringify({ force: true }));
  for (const [argv, env] of [
    [['auth', 'login'], { AGENT_DEVICE_FORCE: 'true' }],
    [['auth', 'login', '--config', configPath], {}],
  ] as const) {
    const parsed = resolveCliOptions([...argv], { cwd: process.cwd(), env: isolatedEnv(env) });
    assert.equal(parsed.flags.force, undefined, argv.join(' '));
  }
  const typed = resolveCliOptions(['auth', 'login', '--force'], {
    cwd: process.cwd(),
    env: isolatedEnv({}),
  });
  assert.equal(typed.flags.force, true);
});

// #3260: --text-stdin makes fill block on stdin, so only a typed flag may turn it on.
test('fill --text-stdin has no environment default', () => {
  const parsed = resolveCliOptions(['fill', '@e3', 'typed text'], {
    cwd: process.cwd(),
    env: isolatedEnv({ AGENT_DEVICE_TEXT_STDIN: '1' }),
  });

  assert.equal(parsed.flags.textStdin, undefined);
});

test('a config file cannot set fill --text-stdin', () => {
  const configPath = `${mkdtempForTestSync('agent-device-cli-config-')}/config.json`;
  fs.writeFileSync(configPath, JSON.stringify({ textStdin: true }));

  assert.throws(
    () =>
      resolveCliOptions(['fill', '@e3', 'typed text', '--config', configPath], {
        cwd: process.cwd(),
        env: isolatedEnv({}),
      }),
    /Config key "textStdin" is not allowed/,
  );
});

test('a typed --text-stdin reaches fill', () => {
  const parsed = resolveCliOptions(['fill', '@e3', '--text-stdin'], {
    cwd: process.cwd(),
    env: isolatedEnv({}),
  });

  assert.equal(parsed.flags.textStdin, true);
});

// #4298: device status and device release treat selectors as explicit-only so project config
// (like an iOS udid) never hides claims or overrides an explicit serial/platform.
test('device selectors from a project config never reach device status or device release', () => {
  const projectDir = mkdtempForTestSync('agent-device-project-config-');
  fs.writeFileSync(
    `${projectDir}/agent-device.json`,
    JSON.stringify({
      platform: 'ios',
      udid: '01234567-89AB-CDEF-0123-456789ABCDEF',
      session: 'ios-session',
    }),
  );

  const statusWithoutFlags = resolveCliOptions(['device', 'status'], {
    cwd: projectDir,
    env: isolatedEnv({}),
  });
  assert.equal(statusWithoutFlags.flags.platform, undefined);
  assert.equal(statusWithoutFlags.flags.udid, undefined);

  const statusWithExplicitSerial = resolveCliOptions(
    ['device', 'status', '--platform', 'android', '--serial', 'emulator-5560'],
    {
      cwd: projectDir,
      env: isolatedEnv({}),
    },
  );
  assert.equal(statusWithExplicitSerial.flags.platform, 'android');
  assert.equal(statusWithExplicitSerial.flags.serial, 'emulator-5560');
  assert.equal(statusWithExplicitSerial.flags.udid, undefined);

  const releaseWithExplicitSerial = resolveCliOptions(
    ['device', 'release', '--platform', 'android', '--serial', 'emulator-5560', '--stale'],
    {
      cwd: projectDir,
      env: isolatedEnv({}),
    },
  );
  assert.equal(releaseWithExplicitSerial.flags.platform, 'android');
  assert.equal(releaseWithExplicitSerial.flags.serial, 'emulator-5560');
  assert.equal(releaseWithExplicitSerial.flags.udid, undefined);
  assert.equal(releaseWithExplicitSerial.flags.stale, true);
});

test('typed device selectors still reach device status and device release', () => {
  const parsed = resolveCliOptions(
    ['device', 'status', '--platform', 'ios', '--udid', '01234567-89AB-CDEF-0123-456789ABCDEF'],
    {
      cwd: process.cwd(),
      env: isolatedEnv({}),
    },
  );
  assert.equal(parsed.flags.platform, 'ios');
  assert.equal(parsed.flags.udid, '01234567-89AB-CDEF-0123-456789ABCDEF');
});

function projectPinnedTo(config: Record<string, unknown>): string {
  const project = mkdtempForTestSync('agent-device-cli-pin-');
  fs.writeFileSync(path.join(project, 'agent-device.json'), JSON.stringify(config));
  return project;
}

test('without devicePin a configured device stays an overridable default', () => {
  const cwd = projectPinnedTo({ platform: 'ios', device: 'iPad Pro' });
  const parsed = resolveCliOptions(['open', 'com.example.app', '--device', 'iPhone 16'], {
    cwd,
    env: isolatedEnv({}),
  });

  assert.equal(parsed.flags.device, 'iPhone 16');
  assert.equal(parsed.devicePin, undefined);
});

test('a selector-less command inherits the pinned device', () => {
  const cwd = projectPinnedTo({ devicePin: { platform: 'ios', device: 'iPad Pro' } });
  const parsed = resolveCliOptions(['open', 'com.example.app'], { cwd, env: isolatedEnv({}) });

  assert.equal(parsed.flags.platform, 'ios');
  assert.equal(parsed.flags.device, 'iPad Pro');
  assert.deepEqual(parsed.devicePin, {
    selector: { platform: 'ios', device: 'iPad Pro' },
    source: { kind: 'project', path: path.join(cwd, 'agent-device.json') },
  });
});

test('commands that do not support --remote-config reject it before reading the file', () => {
  const dir = mkdtempForTestSync('agent-device-cli-no-remote-config-');
  const badPath = path.join(dir, 'bad.json');
  const missingPath = path.join(dir, 'missing.json');
  fs.writeFileSync(badPath, '{not-json');

  for (const [argv, command] of [
    [['auth', 'status', '--remote-config', badPath], 'auth'],
    [['auth', 'status', '--remote-config', missingPath], 'auth'],
    [['web', 'doctor', '--remote-config', missingPath], 'web'],
  ] as const) {
    assert.throws(
      () => resolveCliOptions([...argv], { cwd: dir, env: isolatedEnv({}) }),
      new RegExp(`Flag --remote-config is not supported for command ${command}\\.`),
    );
  }
});

// A `hideTouches` default serves standalone `record`. Limrun and web recorders refuse it, so `test
// --record-video` takes it only when the command line types --hide-touches, while `record` keeps it.
test('test takes --hide-touches only from the command line', () => {
  const env = isolatedEnv({ AGENT_DEVICE_HIDE_TOUCHES: 'true' });
  const defaulted = resolveCliOptions(['test', './flow.ad', '--record-video'], {
    cwd: process.cwd(),
    env,
  });
  assert.equal(defaulted.flags.hideTouches, undefined);

  const typed = resolveCliOptions(['test', './flow.ad', '--record-video', '--hide-touches'], {
    cwd: process.cwd(),
    env,
  });
  assert.equal(typed.flags.hideTouches, true);

  const record = resolveCliOptions(['record', 'start', './out.mp4'], { cwd: process.cwd(), env });
  assert.equal(record.flags.hideTouches, true);
});

test('wait takes --timeout only from the command line', () => {
  const env = isolatedEnv({ AGENT_DEVICE_TIMEOUT_MS: '5000' });
  const defaulted = resolveCliOptions(['wait', 'text', 'OTP'], {
    cwd: process.cwd(),
    env,
  });
  assert.equal(defaulted.flags.timeoutMs, undefined);

  const typed = resolveCliOptions(['wait', 'text', 'OTP', '--timeout', '20000'], {
    cwd: process.cwd(),
    env,
  });
  assert.equal(typed.flags.timeoutMs, 20000);

  const snapshot = resolveCliOptions(['snapshot'], { cwd: process.cwd(), env });
  assert.equal(snapshot.flags.timeoutMs, 5000);
});
