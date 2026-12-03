import { acquireDeviceClaim } from '@agent-device/daemon-contracts/device-claims';
import * as inventoryContext from '@agent-device/device-selection/device-inventory-context';
import { resolveCommandTimeoutPolicy } from '@agent-device/command-registry/registry';
import {
  INSTALL_SOURCE_DAEMON_DEADLINE_MS,
  INSTALL_SOURCE_DEPLOY_LEDGER_RESERVE_MS,
  resolveCommandRequestTimeoutMs,
} from '@agent-device/command-registry/timeout-policy';
import * as hostCommands from '@agent-device/host-kit/command';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import type { DeviceInventoryRequest } from '@agent-device/contracts/device';
import * as timers from 'node:timers/promises';
import { pack } from 'tar-stream';
import {
  createLocalAppleToolProvider,
  type AppleToolProvider,
} from '@agent-device/platform-apple/tool-provider';
import * as networkTransport from '@agent-device/provision-kit/install-source-network-transport';
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test, vi } from 'vitest';
import {
  PROVIDER_SCENARIO_ANDROID,
  PROVIDER_SCENARIO_IOS_DEVICE,
  PROVIDER_SCENARIO_IOS_SIMULATOR,
  createDemoIosApp,
} from './fixtures.ts';
import {
  createProviderScenarioHarness,
  type ClosableProviderScenarioResource,
  type ProviderScenarioHarness,
} from './harness.ts';

vi.mock('node:timers/promises', async (original) => ({ ...(await original<typeof timers>()) }));

type InstallCommand = 'install' | 'reinstall' | 'install_source';
type InstallCase = InstallCommand | 'install_source URL';

type InstallLedgerCall = Readonly<{
  tool: string;
  args: readonly string[];
  timeoutMs: number;
  /** The virtual time this call actually advanced the shared clock by. */
  elapsedMs: number;
}>;

type InstallRoute =
  | 'iOS physical device'
  | 'iOS simulator'
  | 'Android APK'
  | 'Android AAB fallback'
  | 'Android AAB booting';

class InstallLedger {
  readonly calls: InstallLedgerCall[] = [];
  now = 1_700_000_000_000;

  record(
    tool: string,
    args: readonly string[],
    timeoutMs: number | undefined,
    elapsedMs?: number,
  ): void {
    assert.ok(
      typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs >= 0,
      `Unbounded install phase: ${tool} ${args.join(' ')}`,
    );
    const advancedMs = Math.max(0, elapsedMs ?? timeoutMs - 1);
    this.calls.push({ tool, args: [...args], timeoutMs, elapsedMs: advancedMs });
    this.now += advancedMs;
  }
}

type InstallLedgerScenario = ClosableProviderScenarioResource &
  Readonly<{
    appPath: string;
    claimsDir?: string;
    daemon: ProviderScenarioHarness;
    ledger: InstallLedger;
    selection: Readonly<
      { platform: 'android'; device: string } | { platform: 'ios'; udid: string }
    >;
  }>;

const REQUIRED_DAEMON_RESULT_MARGIN_MS = 30_000;
// The worst case readiness (`ensureReady`, cold boot included) may spend before materialization
// starts. The cold-booting routes below reach about 145 s and none more. The deploy reserve
// excludes this share.
const INSTALL_SOURCE_READINESS_WORST_CASE_MS = 150_000;
// The standalone materialization aggregate, which only applies when no daemon deadline is armed.
const EXPECTED_STANDALONE_SOURCE_BUDGET_MS = 600_000;
// The most materialization may take inside the daemon's source-install work budget: the request
// deadline less the deploy-ledger reserve (#4441, decisions 6827686874/6856998913).
const MAX_DAEMON_SOURCE_MATERIALIZATION_MS =
  INSTALL_SOURCE_DAEMON_DEADLINE_MS - INSTALL_SOURCE_DEPLOY_LEDGER_RESERVE_MS;
// The cutoff a worst-case-readiness route must still receive. A zero cutoff fails a URL install
// to a cold-booting device before a byte is fetched.
const MATERIALIZATION_CUTOFF_FLOOR_MS =
  INSTALL_SOURCE_DAEMON_DEADLINE_MS -
  INSTALL_SOURCE_READINESS_WORST_CASE_MS -
  INSTALL_SOURCE_DEPLOY_LEDGER_RESERVE_MS;
let nextAppleScenarioId = 0;

for (const route of [
  'iOS physical device',
  'iOS simulator',
  'Android APK',
  'Android AAB fallback',
  'Android AAB booting',
] as const) {
  for (const command of ['install', 'reinstall', 'install_source', 'install_source URL'] as const) {
    test(`${route} ${command} leaves 30s for the daemon result`, async () => {
      // A reinstall spends its worst case when the app is present: the uninstall runs.
      const appInstalled = command === 'reinstall';
      await withInstallLedgerScenario(route, appInstalled, async (scenario) => {
        await runInstallCommand(scenario, command);
        const daemonCommand = command === 'install_source URL' ? 'install_source' : command;
        assertInstallLedgerPhaseCoverage(route, daemonCommand, scenario.ledger.calls);
        if (command === 'install_source URL') {
          assert.ok(scenario.ledger.calls.some((call) => call.tool === 'download'));
          assertMaterializationCutoffSplit(route, daemonCommand, scenario.ledger.calls);
        }
        assertLedgerFitsEnvelope(route, daemonCommand, scenario.ledger.calls);
      });
    });
  }
}

for (const command of ['install', 'reinstall', 'install_source'] as const) {
  test(`${command} admits the discovered emulator before deployment`, async () => {
    await withInstallLedgerScenario('Android APK', false, async (scenario) => {
      assert.ok(scenario.claimsDir);
      await acquireDeviceClaim({
        env: { AGENT_DEVICE_CLAIMS_DIR: scenario.claimsDir },
        device: PROVIDER_SCENARIO_ANDROID,
        session: 'foreign-session',
        workspace: '/foreign-worktree',
        stateDir: path.join(path.dirname(scenario.daemon.stateDir), 'foreign-state'),
        reconcileOrphanedDeviceClaim: async () => ({
          status: 'retained',
          reason: 'live-test-owner',
        }),
      });
      await assert.rejects(runInstallCommand(scenario, command), { code: 'DEVICE_IN_USE' });
      assert.ok(scenario.ledger.calls.some((call) => call.args.includes('sys.boot_completed')));
      assert.ok(
        !scenario.ledger.calls.some(
          (call) => call.args.includes('install') || call.args.includes('uninstall'),
        ),
      );
    });
  });
}

async function withInstallLedgerScenario<T>(
  route: InstallRoute,
  appInstalled: boolean,
  run: (scenario: InstallLedgerScenario) => Promise<T>,
): Promise<T> {
  const ledger = new InstallLedger();
  vi.spyOn(Date, 'now').mockImplementation(() => ledger.now);
  vi.spyOn(timers, 'setTimeout').mockImplementation(async (ms = 1, value) => {
    ledger.record('sleep', [], ms, ms);
    return value;
  });
  let scenario: InstallLedgerScenario | undefined;
  try {
    scenario = isAndroidRoute(route)
      ? await createAndroidScenario(route, ledger, appInstalled)
      : await createIosScenario(route, ledger);
    return await run(scenario);
  } finally {
    try {
      await scenario?.close();
    } finally {
      vi.restoreAllMocks();
    }
  }
}

async function runInstallCommand(
  scenario: InstallLedgerScenario,
  command: InstallCase,
): Promise<void> {
  const client = scenario.daemon.client();
  if (command === 'install' || command === 'reinstall') {
    await client.apps[command]({
      app: 'com.example.demo',
      appPath: scenario.appPath,
      ...scenario.selection,
    });
    return;
  }
  const fromUrl = command === 'install_source URL';
  if (fromUrl) stubSourceDownload(scenario);
  await client.apps.installFromSource({
    source: fromUrl
      ? {
          kind: 'url',
          url: `https://artifacts.example.com/${path.basename(scenario.appPath)}${scenario.appPath.endsWith('.app') ? '.tar' : ''}`,
        }
      : { kind: 'path', path: scenario.appPath },
    ...scenario.selection,
  });
}

function stubSourceDownload(scenario: InstallLedgerScenario): void {
  const timeouts = new WeakMap<AbortSignal, number>();
  const any = AbortSignal.any.bind(AbortSignal);
  // Record the armed budget without letting the real timer fire: the ledger proves the derived
  // values, while actual expiry is proven by the router and provision-kit deadline tests. A
  // composed signal's effective budget is its shortest part, the same way AbortSignal.any picks
  // the first reason to fire.
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const controller = new AbortController();
    timeouts.set(controller.signal, ms);
    return controller.signal;
  });
  vi.spyOn(AbortSignal, 'any').mockImplementation((signals) => {
    const signal = any(signals);
    const armed = signals
      .map((part) => timeouts.get(part))
      .filter((ms): ms is number => ms !== undefined);
    if (armed.length > 0) timeouts.set(signal, Math.min(...armed));
    return signal;
  });
  vi.spyOn(dns, 'lookup').mockImplementation(
    async () =>
      [{ address: '93.184.216.34', family: 4 }] as unknown as Awaited<
        ReturnType<typeof dns.lookup>
      >,
  );
  vi.spyOn(networkTransport, 'requestApprovedUrl').mockImplementation(
    async (request): Promise<networkTransport.InstallSourceNetworkResponse> => {
      scenario.ledger.record('download', [request.url.toString()], timeouts.get(request.signal), 0);
      return {
        statusCode: 200,
        headers: {},
        body: downloadBody(scenario.appPath),
        close: async () => {},
      };
    },
  );
}

async function createIosScenario(
  route: 'iOS physical device' | 'iOS simulator',
  ledger: InstallLedger,
): Promise<InstallLedgerScenario> {
  const scenarioId = ++nextAppleScenarioId;
  const device =
    route === 'iOS physical device'
      ? {
          ...PROVIDER_SCENARIO_IOS_DEVICE,
          id: `${PROVIDER_SCENARIO_IOS_DEVICE.id}-${scenarioId}`,
          iosPhysicalDeviceBackend: 'coredevice' as const,
        }
      : {
          ...PROVIDER_SCENARIO_IOS_SIMULATOR,
          id: `sim-install-ledger-${scenarioId}`,
          booted: false,
        };
  const { tempRoot, appPath } = createDemoIosApp('agent-device-install-ledger-ios-');
  vi.spyOn(hostCommands, 'runCmd').mockImplementation(async (command, args, options = {}) => {
    assert.equal(command, 'open');
    ledger.record(command, args, options.timeoutMs);
    return { stdout: '', stderr: '', exitCode: 0 };
  });
  const daemon = await createProviderScenarioHarness({
    deviceInventoryProvider: async () => [device],
    appleToolProvider: () => createInstallLedgerAppleToolProvider(route, device.id, ledger),
  });
  return {
    appPath,
    daemon,
    ledger,
    selection: { platform: 'ios', udid: device.id },
    close: async () => {
      fs.rmSync(tempRoot, { recursive: true, force: true });
      await daemon.close();
    },
  };
}

function createInstallLedgerAppleToolProvider(
  route: 'iOS physical device' | 'iOS simulator',
  deviceId: string,
  ledger: InstallLedger,
): AppleToolProvider {
  const ok = { stdout: '', stderr: '', exitCode: 0 };
  let simulatorBooted = false;
  return createLocalAppleToolProvider({
    whichCommand: async () => true,
    runCommand: async (command, argv, options) => {
      const tool = command === 'xcrun' ? argv[0] : command;
      const args = command === 'xcrun' ? argv.slice(1) : argv;
      assert.ok(tool);
      ledger.record(tool, args, options?.timeoutMs);
      switch (tool) {
        case 'plutil':
          // Conversion and extraction can both fail before the XML reader resolves the identity.
          return { ...ok, exitCode: 1 };
        case 'simctl':
          if (args.includes('list')) {
            return {
              ...ok,
              stdout: JSON.stringify({
                devices: {
                  'iOS 18.5': [{ udid: deviceId, state: simulatorBooted ? 'Booted' : 'Shutdown' }],
                },
              }),
            };
          }
          if (args.includes('boot')) {
            simulatorBooted = true;
            return ok;
          }
          assert.ok(
            ['bootstatus', 'install', 'uninstall'].some((action) => args.includes(action)),
            args.join(' '),
          );
          return ok;
        case 'devicectl':
          assert.equal(route, 'iOS physical device');
          if (args.includes('details')) {
            writeCoreDeviceDetailsJson(args);
            return ok;
          }
          assert.ok(args.includes('install') || args.includes('uninstall'), args.join(' '));
          return ok;
        default:
          throw new Error(`Unscripted Apple install tool: ${command} ${argv.join(' ')}`);
      }
    },
  });
}

function writeCoreDeviceDetailsJson(args: readonly string[]): void {
  const jsonOutputIndex = args.indexOf('--json-output');
  const jsonPath = jsonOutputIndex >= 0 ? args[jsonOutputIndex + 1] : undefined;
  assert.ok(jsonPath, `devicectl details call did not include --json-output: ${args.join(' ')}`);
  fs.writeFileSync(
    jsonPath,
    JSON.stringify({
      result: {
        connectionProperties: { tunnelState: 'connected', tunnelIPAddress: '127.0.0.1' },
        deviceProperties: {
          bootState: 'booted',
          developerModeStatus: 'enabled',
          ddiServicesAvailable: true,
        },
      },
    }),
  );
}

async function createAndroidScenario(
  route: Extract<InstallRoute, `Android ${string}`>,
  ledger: InstallLedger,
  appInstalled: boolean,
): Promise<InstallLedgerScenario> {
  const tempRoot = mkdtempForTestSync('agent-device-install-ledger-android-');
  const appPath = path.join(tempRoot, route === 'Android APK' ? 'Demo.apk' : 'Demo.aab');
  fs.writeFileSync(appPath, 'placeholder artifact');
  for (const tool of ['adb', 'emulator', 'bundletool']) {
    fs.writeFileSync(path.join(tempRoot, tool), '', { mode: 0o755 });
  }
  const aaptPath = path.join(tempRoot, 'build-tools', '99.0.0', 'aapt');
  fs.mkdirSync(path.dirname(aaptPath), { recursive: true });
  fs.writeFileSync(aaptPath, '', { mode: 0o755 });
  let installed = appInstalled;
  let launched = route === 'Android AAB booting';
  let bootProbeCapMs: number | undefined;
  const device = {
    ...PROVIDER_SCENARIO_ANDROID,
    id: launched ? 'emulator-5554' : 'Pixel_8',
    booted: false,
  };
  vi.spyOn(hostCommands, 'runCmdDetached').mockImplementation((command) => {
    assert.equal(command, 'emulator');
    launched = true;
    return 4242;
  });
  const ok = { stdout: '', stderr: '', exitCode: 0 };
  function runAdb(args: readonly string[], options: hostCommands.ExecOptions) {
    assert.equal(args[args.indexOf('-s') + 1], 'emulator-5554');
    if (args.some((arg) => arg.includes('sys.boot_completed'))) {
      assert.ok(options.timeoutMs);
      bootProbeCapMs ??= options.timeoutMs;
      const ready = options.timeoutMs < bootProbeCapMs;
      // Leave room for the poll sleep; complete only when the real boot deadline narrows a probe.
      ledger.record('adb', args, options.timeoutMs, ready ? undefined : options.timeoutMs - 1_001);
      return { ...ok, stdout: ready ? '1' : '0' };
    }
    ledger.record('adb', args, options.timeoutMs);
    if (args.includes('install')) installed = true;
    if (args.includes('uninstall')) installed = false;
    if (args.join(' ').includes('packages')) {
      return { ...ok, stdout: installed ? 'package:com.example.demo\n' : '' };
    }
    return { ...ok, stdout: 'Success' };
  }
  vi.spyOn(hostCommands, 'runCmd').mockImplementation(async (command, args, options = {}) => {
    if (command === 'adb') return runAdb(args, options);
    ledger.record(command, args, options.timeoutMs);
    switch (command) {
      case '/usr/bin/lsappinfo':
        return ok;
      case '/usr/sbin/sysctl':
        return { ...ok, stdout: '1' };
      case 'bundletool':
        if (args.includes('install-apks')) {
          assert.equal(args[args.indexOf('--device-id') + 1], 'emulator-5554');
          installed = true;
        }
        return ok;
      default:
        assert.ok(command === 'unzip' || path.basename(command) === 'aapt', command);
        return { ...ok, exitCode: 1 };
    }
  });
  const inventory = async (request: DeviceInventoryRequest = {}) =>
    launched
      ? [{ ...device, id: 'emulator-5554' }]
      : request.androidAvdSelection === 'running-only'
        ? []
        : [device];
  vi.spyOn(inventoryContext, 'listLocalDeviceInventory').mockImplementation(inventory);
  const daemon = await createProviderScenarioHarness({
    deviceInventoryProvider: inventory,
    env: {
      PATH: tempRoot,
      ANDROID_HOME: tempRoot,
      ANDROID_SDK_ROOT: tempRoot,
      AGENT_DEVICE_CLAIMS_DIR: path.join(tempRoot, 'claims'),
    },
  });
  return {
    appPath,
    daemon,
    ledger,
    selection: { platform: 'android', device: device.name },
    claimsDir: path.join(tempRoot, 'claims'),
    close: async () => {
      await daemon.close();
    },
  };
}

function downloadBody(appPath: string): Readable {
  if (!appPath.endsWith('.app')) return Readable.from([fs.readFileSync(appPath)]);
  const archive = pack();
  archive.entry({ name: 'Demo.app/Info.plist' }, fs.readFileSync(path.join(appPath, 'Info.plist')));
  archive.finalize();
  return archive;
}

function isAndroidRoute(route: InstallRoute): route is Extract<InstallRoute, `Android ${string}`> {
  return route.startsWith('Android');
}

function assertLedgerFitsEnvelope(
  route: string,
  command: InstallCommand,
  ledger: readonly InstallLedgerCall[],
): void {
  const envelopeMs = resolveCommandRequestTimeoutMs(resolveCommandTimeoutPolicy(command), {
    positionals: [],
    flags: {},
  });
  assert.ok(envelopeMs !== undefined, `${command} must declare a bounded envelope`);
  // On a daemon route the download timer is the armed request cutoff: the request deadline less
  // the deploy-ledger reserve, derived from the admission — never the standalone 600s aggregate,
  // which cannot fit this sum once the download call is included below.
  for (const call of ledger.filter(({ tool }) => tool === 'download')) {
    assert.ok(
      call.timeoutMs <= MAX_DAEMON_SOURCE_MATERIALIZATION_MS,
      `${route} ${command} download must run under the daemon-derived cutoff ` +
        `(<= ${MAX_DAEMON_SOURCE_MATERIALIZATION_MS}ms), got ${call.timeoutMs}ms`,
    );
    assert.notEqual(
      call.timeoutMs,
      EXPECTED_STANDALONE_SOURCE_BUDGET_MS,
      `${route} ${command} download must not fall back to the standalone 600s budget on a daemon route`,
    );
  }
  // The whole route — readiness, download and the deploy ledger — must fit the envelope with the
  // result margin left over, so a 600s download value fails this sum. On a URL route the readiness
  // part enters only as the time the clock actually advanced: the daemon derives the cutoff from
  // the real clock after readiness, so a probe that returned early never charged its full timeout.
  // The deploy part stays at each phase's armed timeout, its worst case.
  const downloadAt = ledger.findIndex((call) => call.tool === 'download');
  const virtualElapsedMs = ledger.reduce(
    (total, call, index) =>
      downloadAt >= 0 && index < downloadAt
        ? total + call.elapsedMs
        : total + (call.tool === 'download' ? call.timeoutMs : Math.max(0, call.timeoutMs - 1)),
    0,
  );
  assert.ok(
    virtualElapsedMs + REQUIRED_DAEMON_RESULT_MARGIN_MS <= envelopeMs,
    `${route} ${command} ledger worst case (${virtualElapsedMs}ms) + ` +
      `${REQUIRED_DAEMON_RESULT_MARGIN_MS}ms margin exceeds the ${envelopeMs}ms envelope.\n` +
      `Ledger:\n${JSON.stringify(ledger, null, 2)}`,
  );
}

/**
 * #4726: the daemon derives the materialization cutoff after `ensureReady` has run, so the
 * deploy-ledger reserve must cover only the phases after materialization. The named readiness and
 * deploy shares must sum with the cutoff and the result margin to the whole envelope, the recorded
 * per-phase sums must fit their shares, and the armed download timer proves a cold-booting route
 * still gets a positive cutoff — a zero cutoff fails a URL install before a byte is fetched.
 */
function assertMaterializationCutoffSplit(
  route: string,
  command: InstallCommand,
  ledger: readonly InstallLedgerCall[],
): void {
  // Readiness trades only against the cutoff duration, so the worst readiness plus the cutoff it
  // leaves, the deploy reserve and the result margin must cover the envelope exactly.
  const envelopeMs = resolveCommandRequestTimeoutMs(resolveCommandTimeoutPolicy(command), {
    positionals: [],
    flags: {},
  });
  assert.ok(envelopeMs !== undefined, `${command} must declare a bounded envelope`);
  assert.equal(
    INSTALL_SOURCE_READINESS_WORST_CASE_MS +
      MATERIALIZATION_CUTOFF_FLOOR_MS +
      INSTALL_SOURCE_DEPLOY_LEDGER_RESERVE_MS +
      REQUIRED_DAEMON_RESULT_MARGIN_MS,
    envelopeMs,
    `${route}: readiness + cutoff + deploy reserve + margin must cover the ${envelopeMs}ms envelope`,
  );
  assert.ok(
    MATERIALIZATION_CUTOFF_FLOOR_MS > 0,
    `a ${INSTALL_SOURCE_READINESS_WORST_CASE_MS}ms cold boot must leave a positive cutoff, got ` +
      `${MATERIALIZATION_CUTOFF_FLOOR_MS}ms`,
  );
  const downloadAt = ledger.findIndex((call) => call.tool === 'download');
  assert.ok(downloadAt >= 0, `${route}: no recorded download call`);
  const elapsed = (calls: readonly InstallLedgerCall[]) =>
    calls.reduce((total, call) => total + Math.max(0, call.timeoutMs - 1), 0);
  const readinessMs = elapsed(ledger.slice(0, downloadAt));
  const deployMs = elapsed(ledger.slice(downloadAt + 1));
  assert.ok(
    readinessMs <= INSTALL_SOURCE_READINESS_WORST_CASE_MS,
    `${route}: readiness used ${readinessMs}ms, over the ` +
      `${INSTALL_SOURCE_READINESS_WORST_CASE_MS}ms share the reserve excludes`,
  );
  assert.ok(
    deployMs <= INSTALL_SOURCE_DEPLOY_LEDGER_RESERVE_MS,
    `${route}: post-materialization deploy used ${deployMs}ms, over the ` +
      `${INSTALL_SOURCE_DEPLOY_LEDGER_RESERVE_MS}ms reserve`,
  );
  // The armed download timer is the cutoff production derived for this route at this readiness.
  // A cold-booting route keeping >= the floor is the regression: charging readiness to the reserve
  // too armed a cutoff below the floor (and 0ms at a >= 120s cold boot).
  const armedDownloadMs = ledger[downloadAt]!.timeoutMs;
  assert.ok(
    armedDownloadMs >= MATERIALIZATION_CUTOFF_FLOOR_MS,
    `${route}: after ${readinessMs}ms of readiness the download must keep a cutoff of at least ` +
      `${MATERIALIZATION_CUTOFF_FLOOR_MS}ms, got ${armedDownloadMs}ms`,
  );
}

function assertInstallLedgerPhaseCoverage(
  route: InstallRoute,
  command: InstallCommand,
  ledger: readonly InstallLedgerCall[],
): void {
  const expected = isAndroidRoute(route)
    ? [
        'sys.boot_completed',
        ...(route === 'Android APK' ? ['install'] : ['build-apks', 'install-apks']),
      ]
    : route === 'iOS simulator'
      ? ['list', 'boot', 'bootstatus', 'open', 'install']
      : ['details', 'install'];
  if (!isAndroidRoute(route)) expected.push('plutil', '-convert', '-extract');
  if (command === 'reinstall') expected.push('uninstall');
  if (isAndroidRoute(route)) {
    assert.ok(
      ledger.filter((call) => call.tool === 'adb' && call.args.join(' ').includes('packages'))
        .length >= 2,
      'missing before/after package inventories',
    );
    if (command !== 'reinstall') expected.push('unzip');
  }
  for (const phase of expected) {
    assert.ok(
      ledger.some((call) => call.tool === phase || call.args.includes(phase)),
      `${route} ${command}: missing ${phase} phase. Ledger: ${JSON.stringify(ledger)}`,
    );
  }
}
