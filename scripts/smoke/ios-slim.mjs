import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const env = process.env;
assert.equal(process.platform, 'darwin');
assert.equal(env.GITHUB_ACTIONS, 'true');
const workers = Number(env.IOS_SLIM_WORKERS);
assert.ok(workers === 2 || workers === 4);
const run = `apple-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`;
const homeFile = path.join(env.RUNNER_TEMP, 'ios-simlock-home');
const receipt = 'test/artifacts/ios-slim.json';
const execute = promisify(execFile);

async function simlock(...args) {
  const cmd = path.join(env.RUNNER_TEMP, 'ios-tools/node_modules/.bin/simlock');
  const { stdout } = await execute(cmd, args, {
    env: { ...env, SIMLOCK_HOME: fs.readFileSync(homeFile, 'utf8') },
    timeout: args[0] === 'lease' ? 600_000 : 60_000,
    killSignal: 'SIGKILL',
  });
  return stdout;
}

async function together(tasks) {
  const results = await Promise.allSettled(tasks);
  const errors = results.filter((result) => result.status === 'rejected');
  if (errors.length) throw new AggregateError(errors.map((result) => result.reason));
}

async function lease() {
  const home = fs.mkdtempSync('/tmp/ios-ci-');
  fs.writeFileSync(homeFile, home);
  fs.writeFileSync(
    path.join(home, 'config.json'),
    JSON.stringify({
      drivers: { ios: { deviceSet: 'default' } },
      capacity: {
        strategy: 'fixed',
        config: {
          maxRunning: workers,
          ios: { maxRunning: workers, maxDevices: workers },
        },
      },
      warmPool: { enabled: false },
      update: { check: false },
    }),
  );
  const { stdout } = await execute('xcrun', ['simctl', 'list', 'devices', '-j'], {
    timeout: 30000,
  });
  const runtime = Object.entries(JSON.parse(stdout).devices).find(([, devices]) =>
    devices.some((device) => device.udid === env.FULL_UDID),
  )?.[0];
  const version = runtime?.split('SimRuntime.iOS-')[1]?.replaceAll('-', '.');
  assert.ok(version);
  const started = Date.now();
  const grants = [];
  fs.mkdirSync('test/artifacts', { recursive: true });
  await simlock('status', '--json');
  await together(
    Array.from({ length: workers }, async (_, index) => {
      const { device, environment } = JSON.parse(
        await simlock(
          'lease',
          '--platform',
          'ios',
          '--device',
          'iPhone 17 Pro',
          '--os',
          version,
          '--mode',
          'slim',
          '--agent-id',
          `smoke-${index}`,
          '--run',
          run,
          '--detach',
          '--ttl',
          '90m',
          '--timeout',
          '9m',
        ),
      );
      const udid = device.driverDeviceId;
      assert.equal(device.mode, 'slim');
      assert.ok(udid && !device.spec.physical && !environment.SIMLOCK_IOS_DEVICE_SET);
      grants[index] = {
        udid,
        mode: device.mode,
        os: device.spec.osVersion,
        readyMs: Date.now() - started,
      };
      fs.writeFileSync(
        receipt,
        JSON.stringify({ sha: env.GITHUB_SHA, full: env.FULL_UDID, grants }),
      );
    }),
  );
  assert.equal(new Set([env.FULL_UDID, ...grants.map((g) => g.udid)]).size, workers + 1);
}

async function prepare() {
  const { grants, full } = JSON.parse(fs.readFileSync(receipt, 'utf8'));
  assert.equal(full, env.AGENT_DEVICE_IOS_UDID);
  assert.equal(grants.length, workers);
  await together(
    grants.map(async ({ udid }, index) => {
      const derived = env.AGENT_DEVICE_IOS_RUNNER_DERIVED_PATH;
      await execute('cp', ['-cR', derived, `${derived}-slim-${index}`], { timeout: 90000 });
      await execute('xcrun', ['simctl', 'install', udid, env.AGENT_DEVICE_FIXTURE_APP_PATH], {
        timeout: 120000,
      });
      await execute(
        'xcrun',
        [
          'simctl',
          'spawn',
          udid,
          'defaults',
          'write',
          'com.apple.keyboard.preferences',
          'AutomaticMinimizationEnabled',
          '-bool',
          'false',
        ],
        { timeout: 30000 },
      );
    }),
  );
  console.log(grants.map((g) => g.udid).join(','));
}

async function release() {
  if (!fs.existsSync(homeFile)) return;
  try {
    await together(
      Array.from({ length: workers }, async (_, index) => {
        const state = `${env.IOS_STATE_DIR}-slim-${index}`;
        if (fs.existsSync(state)) {
          await execute(
            process.execPath,
            ['bin/agent-device.mjs', 'daemon', 'stop', '--state-dir', state, '--clean'],
            { timeout: 60000, killSignal: 'SIGKILL' },
          );
        }
      }),
    );
  } finally {
    try {
      // The run includes pending requests and grants whose CLI exited before writing a receipt.
      console.log(await simlock('release', '--run', run));
    } finally {
      await simlock('daemon', 'stop');
    }
  }
}

switch (process.argv[2]) {
  case 'lease':
    await lease();
    break;
  case 'prepare':
    await prepare();
    break;
  case 'release':
    await release();
    break;
  default:
    throw new Error('Expected lease, prepare or release');
}
