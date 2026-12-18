import assert from 'node:assert/strict';
import path from 'node:path';
import type { DeviceInventoryRequest } from '@agent-device/contracts/device';
import * as hostFiles from '@agent-device/host-kit/host-file';
import { test, vi } from 'vitest';
import { AppError, createRequestCanceledError } from '@agent-device/kernel/errors';
import type {
  DeviceInventoryHostFor,
  HostCommandRequest,
  PlatformRequestScope,
} from '@agent-device/contracts/platform-runtime-host';
import { mkdtempForTest } from './__tests__/test-utils/tmp-dir.ts';
import { createAndroidInventory } from './inventory.ts';

const scope: PlatformRequestScope = {
  signal: new AbortController().signal,
  diagnostics: { emit: () => undefined },
  progress: { report: () => undefined },
};

const PROPS_PROBE =
  'getprop sys.boot_completed; getprop ro.boot.qemu.avd_name; getprop persist.sys.avd_name; ' +
  'getprop ro.product.model; getprop ro.build.version.release; getprop ro.build.characteristics';

/** One line per property, in the props probe's order. */
function props(lines: readonly string[]): string {
  return `${lines.join('\n')}\n`;
}

const RUNNING_EMULATOR_PROBES: ReadonlyArray<readonly [string, string]> = [
  [PROPS_PROBE, props(['1', 'Pixel_9_Pro_XL', '', 'sdk_gphone16k_arm64', '17', 'phone'])],
  ['pm\0list\0features', 'feature:android.hardware.wifi\n'],
];

const isShellProbe = (call: HostCommandRequest) => call.args.includes('shell');

test.each(['apksim:5555', 'emulator-5586'])(
  'keeps ADB serial %s for a regular droidsim model',
  async (serial) => {
    const inventory = createAndroidInventory(
      createHost(async ({ args }) => {
        if (args[0] === 'devices') return result(serial + ' device model:droidsim\n');
        if (args.includes('getprop')) return result('0');
        if (args.includes(PROPS_PROBE))
          return result(props(['1', 'Custom', '', 'droidsim', '17', 'phone']));
        return result('');
      }),
    );
    const rows = await inventory.discover({ serial, androidAvdSelection: 'running-only' }, scope);
    assert.equal(rows[0]?.id, serial);
    assert.notEqual(rows[0]?.kind, 'simulator');
  },
);

test.each(['timeout', 'failure'])(
  'keeps ordinary AVDs after an inconclusive droidsim probe on %s',
  async (failure) => {
    const inventory = createAndroidInventory(
      createHost(async ({ args }) => {
        if (args[0] === 'devices')
          return result('emulator-5586 device model:droidsim\nphone device model:Pixel\n');
        if (args.includes('getprop')) {
          if (failure === 'timeout') throw new AppError('COMMAND_FAILED', 'timeout');
          return result('1', 'offline', 1);
        }
        if (args.includes(PROPS_PROBE))
          return result(props(['1', 'Custom', '', 'droidsim', '17', 'phone']));
        return result('');
      }),
    );
    assert.deepEqual(
      (await inventory.discover({ androidAvdSelection: 'running-only' }, scope)).map((d) => d.id),
      ['emulator-5586', 'phone'],
    );
    const [selected] = await inventory.discover(
      { serial: 'emulator-5586', androidAvdSelection: 'running-only' },
      scope,
    );
    assert.equal(selected?.name, 'Custom');
    assert.equal(selected?.target, 'mobile');
    assert.equal(selected?.booted, true);
  },
);

test('cancellation during the APKSim identity probe skips ordinary probes', async () => {
  const controller = new AbortController();
  const inventory = createAndroidInventory(
    createHost(async ({ args }) => {
      if (args[0] === 'devices') return result('emulator-5586 device model:droidsim\n');
      assert.ok(args.includes('ro.droidsim'));
      controller.abort();
      throw controller.signal.reason;
    }),
  );
  await assert.rejects(inventory.discover({}, { ...scope, signal: controller.signal }), {
    name: 'AbortError',
  });
});

test('forwards a typed cancellation from the identity probe', async () => {
  const canceled = createRequestCanceledError();
  const inventory = createAndroidInventory(
    createHost(async ({ args }) => {
      if (args[0] === 'devices') return result('emulator-5586 device model:droidsim\n');
      throw canceled;
    }),
  );
  await assert.rejects(inventory.discover({}, scope), (error) => error === canceled);
});

test('the APKSim ADB endpoint cannot claim a second identity', async () => {
  const inventory = createAndroidInventory(
    createHost(async ({ args }) => {
      if (args.includes('getprop')) return result('1');
      assert.deepEqual(args, ['devices', '-l']);
      return result(
        'emulator-5584 device product:droidsim_x86_64 model:droidsim device:droidsim\n',
      );
    }),
  );
  await assert.rejects(inventory.discover({ serial: 'emulator-5584' }, scope), {
    code: 'UNSUPPORTED_OPERATION',
    details: {
      reason: 'android_apksim_adb_endpoint',
      field: 'serial',
      retriable: false,
      dispatched: 'no',
    },
  });
  assert.deepEqual(await inventory.discover({ androidAvdSelection: 'running-only' }, scope), []);
});

test.skipIf(process.platform === 'win32')(
  'apksim discovery requires an explicit allowed instance and no adb tools',
  async ({ onTestFinished }) => {
    const home = hostFiles.realHostPathSync(await mkdtempForTest('ad-'));
    const mock = vi.spyOn(hostFiles, 'hostHomeDirectory').mockReturnValue(home);
    onTestFinished(async () => {
      mock.mockRestore();
      await hostFiles.removeHostPath(home);
    });
    const base = createHost(async () => {
      throw new Error('unexpected adb probe');
    });
    const inventory = createAndroidInventory({
      ...base,
      commands: {
        ...base.commands,
        which: async (name) => (name === 'android' ? '/bin/android' : undefined),
      },
    });
    const serial = 'apksim:sample';
    assert.deepEqual(await inventory.discover({ serial }, scope), [
      {
        id: serial,
        kind: 'simulator',
        name: 'sample',
        platform: 'android',
        target: 'mobile',
        booted: true,
      },
    ]);
    assert.deepEqual(
      await inventory.discover({ serial, androidSerialAllowlist: ['elsewhere'] }, scope),
      [],
    );
    await assert.rejects(inventory.discover({ serial: 'apksim:../invalid' }, scope), {
      code: 'INVALID_ARGS',
    });
    await assert.rejects(createAndroidInventory(base).discover({ serial }, scope), {
      code: 'TOOL_MISSING',
    });
    await hostFiles.chmodHostFile(home, 0o770);
    await assert.rejects(inventory.discover({ serial }, scope), { code: 'COMMAND_FAILED' });
  },
);

test.skipIf(process.platform === 'win32')(
  'lists app simulators after ADB devices only when the request includes them',
  async ({ onTestFinished }) => {
    const home = hostFiles.realHostPathSync(await mkdtempForTest('ad-'));
    onTestFinished(async () => await hostFiles.removeHostPath(home));
    for (const name of ['demo', 'other'])
      hostFiles.ensureHostDirectorySync(path.join(home, '.apksim', 'run', name));
    const run = async ({ args }: HostCommandRequest) =>
      result(args[0] === 'devices' ? 'phone device model:Pixel\n' : '');
    const withHome = (host: DeviceInventoryHostFor<'android'>) => ({
      ...host,
      homeDirectory: home,
    });
    const ids = async (
      request: DeviceInventoryRequest,
      host: DeviceInventoryHostFor<'android'> = withHome(createHost(run)),
    ) => (await createAndroidInventory(host).discover(request, scope)).map(({ id }) => id);
    const list = { includeAppSimulators: true } as const;

    assert.deepEqual(await ids({}), ['phone']);
    assert.deepEqual(await ids({ deviceName: 'demo' }), ['phone']);
    assert.deepEqual(await ids(list), ['phone', 'apksim:demo', 'apksim:other']);
    assert.deepEqual(await ids({ ...list, serial: 'phone' }), ['phone']);
    assert.deepEqual(await ids({ ...list, androidSerialAllowlist: ['phone', 'apksim:other'] }), [
      'phone',
      'apksim:other',
    ]);
    assert.deepEqual(await ids(list, { ...createHost(run), homeDirectory: undefined }), ['phone']);

    const noAdb = withHome(
      createHost(async () => {
        throw new Error('unexpected adb probe');
      }, {}),
    );
    assert.deepEqual(await ids({ ...list, serial: 'apksim:demo' }, noAdb), ['apksim:demo']);
    assert.deepEqual(await ids({ ...list, serial: 'apksim:missing' }, noAdb), []);
    const restricted = { ...list, appSimulatorAllowlist: ['apksim:demo'] };
    assert.deepEqual(await ids(restricted, noAdb), ['apksim:demo']);
    assert.deepEqual(await ids({ ...restricted, serial: 'apksim:other' }, noAdb), []);
    assert.deepEqual(await ids(list, noAdb), ['apksim:demo', 'apksim:other']);
    await assert.rejects(ids({}, noAdb), { code: 'TOOL_MISSING' });
    await assert.rejects(ids({ ...list, androidSerialAllowlist: ['phone'] }, noAdb), {
      code: 'TOOL_MISSING',
    });
  },
);

test('an APKSim allowlist does not make a running AVD appear stopped', async () => {
  const host = createHost(async ({ executable, args }) => {
    if (executable === 'emulator') return result('Pixel_9_Pro_XL\n');
    if (args[0] === 'devices') return result('emulator-5554 device model:Pixel_9_Pro_XL\n');
    const probe = RUNNING_EMULATOR_PROBES.find(([fragment]) => args.join('\0').includes(fragment));
    if (probe) return result(probe[1]);
    throw new Error(`Unexpected command: ${executable} ${args.join(' ')}`);
  });
  const devices = await createAndroidInventory({ ...host, homeDirectory: undefined }).discover(
    { includeAppSimulators: true, appSimulatorAllowlist: ['Pixel_9_Pro_XL'] },
    scope,
  );

  assert.deepEqual(
    devices.map(({ id, booted }) => [id, booted]),
    [['emulator-5554', true]],
  );
});

test.each([
  ['include-stopped', true],
  ['running-only', false],
] as const)(
  'Android inventory %s policy owns stopped-AVD placeholder resolution',
  async (androidAvdSelection, includesStoppedAvd) => {
    const calls: HostCommandRequest[] = [];
    const host = createHost(async (request) => {
      calls.push(request);
      const key = request.args.join('\0');
      if (request.executable === 'emulator') return result('Pixel_9_Pro_XL\nLiving_Room_TV\n');
      if (key === 'devices\0-l') {
        return result(
          'List of devices attached\nemulator-5554 device model:Pixel_9_Pro_XL\nphysical-1 device model:Phone\n',
        );
      }
      const probe = RUNNING_EMULATOR_PROBES.find(([fragment]) => key.includes(fragment));
      if (probe) return result(probe[1]);
      throw new Error(`Unexpected command: ${request.executable} ${request.args.join(' ')}`);
    });

    const devices = await createAndroidInventory(host).discover(
      { androidSerialAllowlist: ['emulator-5554'], androidAvdSelection },
      scope,
    );

    assert.deepEqual(
      devices.map((candidate) => [
        candidate.id,
        candidate.name,
        candidate.booted,
        candidate.model,
        candidate.osVersion,
      ]),
      [
        ['emulator-5554', 'Pixel 9 Pro XL', true, 'sdk_gphone16k_arm64', '17'],
        ...(includesStoppedAvd
          ? [['Living_Room_TV', 'Living_Room_TV', false, undefined, undefined] as const]
          : []),
      ],
    );
    // One getprop batch and one feature list per running device, and nothing else on its shell.
    assert.deepEqual(
      calls.filter(isShellProbe).map((call) => call.args),
      [
        ['-s', 'emulator-5554', 'shell', PROPS_PROBE],
        ['-s', 'emulator-5554', 'shell', 'pm', 'list', 'features'],
      ],
    );
    assert.ok(calls.every((call) => call.timeoutMs === 10_000));
    assert.ok(calls.every((call) => call.allowFailure === true));
  },
);

const EMULATOR_CRASHDATA_BANNER =
  'INFO    | Storing crashdata in: /tmp/user/emu-crash-34.2.16.db, detection is enabled for process: 98765';

test.each([
  ['only the crashdata banner', `${EMULATOR_CRASHDATA_BANNER}\n`, []],
  [
    'the crashdata banner beside AVD names',
    `${EMULATOR_CRASHDATA_BANNER}\r\nPixel_9_Pro_XL\r\nwear-os.36\r\n`,
    ['Pixel_9_Pro_XL', 'wear-os.36'],
  ],
] as const)(
  'Android inventory lists only AVD names when emulator -list-avds prints %s',
  async (_case, listAvdsStdout, expectedAvds) => {
    const host = createHost(async (request) => {
      if (request.executable === 'emulator') return result(listAvdsStdout);
      if (request.args.join('\0') === 'devices\0-l') return result('List of devices attached\n');
      throw new Error(`Unexpected command: ${request.executable} ${request.args.join(' ')}`);
    });

    const devices = await createAndroidInventory(host).discover(
      { androidAvdSelection: 'include-stopped' },
      scope,
    );

    assert.deepEqual(
      devices.map((device) => device.id),
      expectedAvds,
    );
  },
);

test('Android inventory leaves model, OS version, and boot state unset when the props probe exits non-zero', async () => {
  const host = createHost(async (request) => {
    const key = request.args.join('\0');
    if (key === 'devices\0-l')
      return result('List of devices attached\nR5CT1 device model:SM_S921B\n');
    if (key.includes(PROPS_PROBE)) return result('', 'error: closed', 1);
    const probe = RUNNING_EMULATOR_PROBES.find(([fragment]) => key.includes(fragment));
    if (probe) return result(probe[1]);
    throw new Error(`Unexpected command: ${request.executable} ${request.args.join(' ')}`);
  });

  const [device] = await createAndroidInventory(host).discover(
    { androidAvdSelection: 'running-only' },
    scope,
  );

  assert.deepEqual(
    [device?.name, device?.booted, device?.model, device?.osVersion, device?.target],
    ['SM S921B', false, undefined, undefined, 'mobile'],
  );
});

test('Android inventory keeps a device whose props probe times out listed with an unknown target', async () => {
  const diagnostics: unknown[] = [];
  const host = createHost(async (request) => {
    const key = request.args.join('\0');
    if (key === 'devices\0-l')
      return result('List of devices attached\nR5CT1 device model:SM_S921B\n');
    if (key.includes(PROPS_PROBE)) {
      throw new AppError('COMMAND_FAILED', 'adb timed out after 10000ms', { timeoutMs: 10_000 });
    }
    const probe = RUNNING_EMULATOR_PROBES.find(([fragment]) => key.includes(fragment));
    if (probe) return result(probe[1]);
    throw new Error(`Unexpected command: ${request.executable} ${request.args.join(' ')}`);
  });

  const [device] = await createAndroidInventory(host).discover(
    { androidAvdSelection: 'running-only' },
    { ...scope, diagnostics: { emit: (event) => diagnostics.push(event) } },
  );

  assert.deepEqual(
    [device?.name, device?.booted, device?.model, device?.target],
    ['SM S921B', false, undefined, undefined],
  );
  assert.equal(diagnostics.length, 1);
});

test('Android inventory fails when the props probe fails for a reason other than a timeout', async () => {
  const host = createHost(async (request) => {
    const key = request.args.join('\0');
    if (key === 'devices\0-l')
      return result('List of devices attached\nR5CT1 device model:SM_S921B\n');
    if (key.includes(PROPS_PROBE)) throw new AppError('COMMAND_FAILED', 'spawn adb EACCES');
    const probe = RUNNING_EMULATOR_PROBES.find(([fragment]) => key.includes(fragment));
    if (probe) return result(probe[1]);
    throw new Error(`Unexpected command: ${request.executable} ${request.args.join(' ')}`);
  });

  await assert.rejects(
    createAndroidInventory(host).discover({ androidAvdSelection: 'running-only' }, scope),
    (error: unknown) => error instanceof AppError && error.message === 'spawn adb EACCES',
  );
});

test.each([
  ['the props name it', props(['1', 'Pixel_9', '', 'sdk_gphone64_arm64', '16', 'emulator']), []],
  [
    'only persist.sys.avd_name names it',
    props(['1', '', 'Pixel_9', 'sdk_gphone64_arm64', '16', 'emulator']),
    [],
  ],
  [
    'no prop names it',
    props(['1', '', '', 'sdk_gphone64_arm64', '16', 'emulator']),
    [['-s', 'emulator-5560', 'emu', 'avd', 'name']],
  ],
] as const)(
  'Android inventory names an emulator from its AVD when %s',
  async (_case, propsOutput, consoleCalls) => {
    const calls: string[][] = [];
    const host = createHost(async (request) => {
      const key = request.args.join('\0');
      if (key === 'devices\0-l') return result('List of devices attached\nemulator-5560 device\n');
      if (key.includes(PROPS_PROBE)) return result(propsOutput);
      if (key.includes('emu\0avd\0name')) {
        calls.push([...request.args]);
        return result('Pixel_9\r\nOK\r\n');
      }
      const probe = RUNNING_EMULATOR_PROBES.find(([fragment]) => key.includes(fragment));
      if (probe) return result(probe[1]);
      throw new Error(`Unexpected command: ${request.executable} ${request.args.join(' ')}`);
    });

    const [device] = await createAndroidInventory(host).discover(
      { androidAvdSelection: 'running-only' },
      scope,
    );

    assert.equal(device?.name, 'Pixel 9');
    assert.deepEqual(calls, consoleCalls);
  },
);

test.each([
  ['feature:android.software.leanback_only\nfeature:android.hardware.wifi\n', 'tv'],
  ['feature:android.hardware.type.television=1\n', 'tv'],
  ['feature:android.hardware.wifi\nfeature:amazon.hardware.fire_tv\n', 'tv'],
  ['feature:android.software.leanback_extra\nfeature:android.hardware.wifi\n', 'mobile'],
] as const)(
  'Android inventory reads the feature list %j as a %s target',
  async (featureList, target) => {
    const host = createHost(async (request) => {
      const key = request.args.join('\0');
      if (key === 'devices\0-l')
        return result('List of devices attached\nR5CT1 device model:Box\n');
      if (key.includes('pm\0list\0features')) return result(featureList);
      const probe = RUNNING_EMULATOR_PROBES.find(([fragment]) => key.includes(fragment));
      if (probe) return result(probe[1]);
      throw new Error(`Unexpected command: ${request.executable} ${request.args.join(' ')}`);
    });

    const [device] = await createAndroidInventory(host).discover(
      { androidAvdSelection: 'running-only' },
      scope,
    );

    assert.equal(device?.target, target);
  },
);

test.each([
  ['a device the request does not select', undefined],
  ['the requested serial', 'AFTKMST12'],
] as const)(
  'Android inventory reads tv from ro.build.characteristics even when the feature list times out on %s',
  async (_case, serial) => {
    const host = createHost(async (request) => {
      const key = request.args.join('\0');
      if (key === 'devices\0-l') {
        return result('List of devices attached\nAFTKMST12 device model:AFTKMST12\n');
      }
      if (key.includes(PROPS_PROBE)) {
        return result(props(['1', '', '', 'AFTKMST12', '9', 'tv']));
      }
      if (key.includes('pm\0list\0features')) {
        throw new AppError('COMMAND_FAILED', 'adb timed out after 10000ms', { timeoutMs: 10_000 });
      }
      throw new Error(`Unexpected command: ${request.executable} ${request.args.join(' ')}`);
    });

    const [device] = await createAndroidInventory(host).discover(
      { serial, androidAvdSelection: 'running-only' },
      scope,
    );

    assert.equal(device?.target, 'tv');
  },
);

test('Android inventory keeps a device whose feature probe times out from failing discovery of another', async () => {
  const diagnostics: unknown[] = [];
  const host = createHost(async (request) => {
    const key = request.args.join('\0');
    if (key === 'devices\0-l') {
      return result(
        'List of devices attached\nemulator-5554 device model:Busy\nemulator-5556 device model:Idle\n',
      );
    }
    if (key.includes('emulator-5554') && key.includes('pm\0list\0features')) {
      throw new AppError('COMMAND_FAILED', 'adb timed out after 10000ms', { timeoutMs: 10_000 });
    }
    const probe = RUNNING_EMULATOR_PROBES.find(([fragment]) => key.includes(fragment));
    if (probe) return result(probe[1]);
    throw new Error(`Unexpected command: ${request.executable} ${request.args.join(' ')}`);
  });

  const devices = await createAndroidInventory(host).discover(
    { androidAvdSelection: 'running-only' },
    { ...scope, diagnostics: { emit: (event) => diagnostics.push(event) } },
  );

  // The stalled feature list takes only the busy device's target with it.
  assert.deepEqual(
    devices.map((device) => [device.id, device.target, device.booted, device.model]),
    [
      ['emulator-5554', undefined, true, 'sdk_gphone16k_arm64'],
      ['emulator-5556', 'mobile', true, 'sdk_gphone16k_arm64'],
    ],
  );
  assert.deepEqual(diagnostics, [
    {
      level: 'warn',
      phase: 'android_inventory_target_probe_failed',
      data: { serial: 'emulator-5554', adbFailure: 'timeout' },
    },
  ]);
});

test('Android inventory still aborts when the request is cancelled during the feature probe', async () => {
  const controller = new AbortController();
  const host = createHost(async (request) => {
    const key = request.args.join('\0');
    if (key === 'devices\0-l') return result('List of devices attached\nemulator-5554 device\n');
    if (key.includes('pm\0list\0features')) {
      controller.abort();
      throw new AppError('COMMAND_FAILED', 'aborted', { timeoutMs: 10_000 });
    }
    const probe = RUNNING_EMULATOR_PROBES.find(([fragment]) => key.includes(fragment));
    if (probe) return result(probe[1]);
    throw new Error(`Unexpected command: ${request.executable} ${request.args.join(' ')}`);
  });

  await assert.rejects(
    createAndroidInventory(host).discover(
      { androidAvdSelection: 'running-only' },
      { ...scope, signal: controller.signal },
    ),
    (error: unknown) => error instanceof AppError && error.code === 'COMMAND_FAILED',
  );
});

test('Android inventory fails when the feature probe of the requested serial times out', async () => {
  const host = createHost(async (request) => {
    const key = request.args.join('\0');
    if (key === 'devices\0-l') return result('List of devices attached\nemulator-5554 device\n');
    if (key.includes('pm\0list\0features')) {
      throw new AppError('COMMAND_FAILED', 'adb timed out after 10000ms', { timeoutMs: 10_000 });
    }
    const probe = RUNNING_EMULATOR_PROBES.find(([fragment]) => key.includes(fragment));
    if (probe) return result(probe[1]);
    throw new Error(`Unexpected command: ${request.executable} ${request.args.join(' ')}`);
  });

  await assert.rejects(
    createAndroidInventory(host).discover(
      { serial: 'emulator-5554', androidAvdSelection: 'running-only' },
      scope,
    ),
    (error: unknown) => error instanceof AppError && error.details?.adbFailure === 'timeout',
  );
});

test('Android inventory fails closed when adb is unavailable', async () => {
  const host = createHost(async () => result(''), { adb: undefined });
  await assert.rejects(
    createAndroidInventory(host).discover({}, scope),
    (error: unknown) => error instanceof AppError && error.code === 'TOOL_MISSING',
  );
});

test('Android inventory honors captured SDK roots and classifies adb transport failures', async () => {
  const calls: HostCommandRequest[] = [];
  const host = createHost(
    async (request) => {
      calls.push(request);
      return result('', 'error: device offline', 1);
    },
    { adb: undefined, emulator: undefined },
    async (candidate) => candidate === '/custom-sdk/platform-tools/adb',
  );

  await assert.rejects(
    createAndroidInventory(host, { sdkRoots: ['/custom-sdk'] }).discover({}, scope),
    (error: unknown) =>
      error instanceof AppError &&
      error.code === 'COMMAND_FAILED' &&
      error.details?.adbFailure === 'device_offline' &&
      error.details?.retriable === true,
  );
  assert.equal(calls[0]?.executable, '/custom-sdk/platform-tools/adb');
});

test('Android inventory prepares the legacy toolchain before an ANDROID_HOME-only discovery', async () => {
  const preparedFamilies: string[] = [];
  const host = {
    ...createHost(
      async (request) => {
        if (request.args.join('\0') === 'devices\0-l') return result('');
        if (request.executable.endsWith('/emulator')) return result('');
        throw new Error(`Unexpected command: ${request.executable} ${request.args.join(' ')}`);
      },
      { adb: undefined, emulator: undefined },
      async (candidate) =>
        candidate === '/android-home/platform-tools/adb' ||
        candidate === '/android-home/emulator/emulator',
    ),
    toolchains: {
      prepare: async (family: string) => {
        preparedFamilies.push(family);
      },
    },
  };

  await createAndroidInventory(host, { sdkRoots: ['/android-home'] }).discover({}, scope);

  assert.deepEqual(preparedFamilies, ['android']);
});

test('Android inventory omits the home SDK root when the host names no home', async () => {
  // The rule: a host that names no home turns off only the home-derived default paths. Discovery
  // must still resolve adb from PATH and list devices, not fail the family (#3794 review).
  const probed: string[] = [];
  const host: DeviceInventoryHostFor<'android'> = {
    ...createHost(async () => result('List of devices attached\n')),
    homeDirectory: undefined,
    files: {
      isExecutable: async (candidate) => {
        probed.push(candidate);
        return false;
      },
      createTemporaryTextFile: async () => {
        throw new Error('unused');
      },
    },
  };

  await createAndroidInventory(host, { sdkRoots: ['/configured-sdk'] }).discover({}, scope);

  // The configured root is still probed; only the home-derived default root turns off. Without
  // the guard, path.join(undefined, 'Android', 'Sdk') throws before adb is ever resolved.
  assert.ok(probed.includes('/configured-sdk/platform-tools/adb'));
  assert.ok(probed.every((candidate) => !candidate.includes('Android')));
});

test('Android inventory classifies a killed adb probe as a timeout', async () => {
  // The exec layer kills a wedged adb with `timeoutMs` in details and no stderr, so discovery
  // must classify it rather than report an unclassified command failure.
  const host = createHost(async () => {
    throw new AppError('COMMAND_FAILED', 'adb timed out after 10000ms', { timeoutMs: 10_000 });
  });

  await assert.rejects(createAndroidInventory(host).discover({}, scope), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.details?.adbFailure, 'timeout');
    assert.match(String(error.details?.hint), /wedged/);
    return true;
  });
});

function createHost(
  run: DeviceInventoryHostFor<'android'>['commands']['run'],
  tools: { adb?: string; emulator?: string } = { adb: 'adb', emulator: 'emulator' },
  isExecutable: DeviceInventoryHostFor<'android'>['files']['isExecutable'] = async () => false,
): DeviceInventoryHostFor<'android'> {
  return {
    commands: {
      which: async (executable) => tools[executable as keyof typeof tools],
      run,
    },
    toolchains: { prepare: async () => undefined },
    files: {
      isExecutable,
      createTemporaryTextFile: async () => {
        throw new Error('unused');
      },
    },
    homeDirectory: '/Users/test',
  };
}

function result(stdout: string, stderr = '', exitCode = 0) {
  return { stdout, stderr, exitCode };
}

test('a serial a provider publishes on the host adb stays out of host discovery and selection', async () => {
  const { excludeAndroidHostSerial } = await import('./adb-host-serial-exclusion.ts');
  const release = excludeAndroidHostSerial('127.0.0.1:62001');
  const inventory = createAndroidInventory(
    createHost(async ({ args }) => {
      if (args[0] === 'devices') {
        return result(
          '127.0.0.1:62001 device model:sdk_gphone\nemulator-5586 device model:Pixel\n',
        );
      }
      if (args.includes(PROPS_PROBE))
        return result(props(['1', 'Pixel', '', 'Pixel', '15', 'phone']));
      return result('');
    }),
  );
  try {
    const listed = await inventory.discover({ androidAvdSelection: 'running-only' }, scope);
    assert.deepEqual(
      listed.map((device) => device.id),
      ['emulator-5586'],
    );
    await assert.rejects(
      inventory.discover({ serial: '127.0.0.1:62001', androidAvdSelection: 'running-only' }, scope),
      (error) =>
        error instanceof AppError &&
        error.code === 'DEVICE_IN_USE' &&
        error.details?.reason === 'android-host-serial-held-by-provider',
    );
  } finally {
    release();
  }
  // After the provider's disconnect the serial is the host's again.
  const after = await inventory.discover({ androidAvdSelection: 'running-only' }, scope);
  assert.ok(after.some((device) => device.id === '127.0.0.1:62001'));
});
