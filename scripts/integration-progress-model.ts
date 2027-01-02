import fs from 'node:fs';
import path from 'node:path';
import { PUBLIC_COMMANDS } from '@agent-device/command-registry/catalog';
import { listCommandMetadata } from '@agent-device/command-surface';
import { getFlagDefinitions } from '@agent-device/command-registry/flag-registry';
import { LEASE_DEVICE_SPEC_KEYS } from '@agent-device/contracts/lease-scope';
import { walkFiles } from './lib/walk-files.ts';

type CoverageMetricKey = 'statements' | 'branches' | 'functions' | 'lines';
type CoverageMetric = { covered?: number; pct?: number; total?: number };
/** One entry of Istanbul's `json-summary` report: `total` or a file path. */
type CoverageSummaryEntry = Partial<Record<CoverageMetricKey, CoverageMetric>>;
type CoverageSummaryJson = Record<string, CoverageSummaryEntry>;

export type IntegrationProgressModel = ReturnType<typeof buildIntegrationProgressModel>;

const EMPTY_COVERAGE_METRIC: CoverageMetric = { pct: 0 };
const EMPTY_STATEMENT_COVERAGE: CoverageMetric = { covered: 0, pct: 0, total: 0 };

export function buildIntegrationProgressModel({ root = process.cwd() } = {}) {
  const coverageSummary = path.join(root, 'coverage/coverage-summary.json');
  const handlerTestDirs = [
    path.join(root, 'packages/daemon/src/sessions/handlers/__tests__'),
    path.join(root, 'packages/daemon/src/execution/handlers/__tests__'),
  ];
  const providerScenarioDir = path.join(root, 'test/integration/provider-scenarios');
  const commandContractFiles = walkFiles(path.join(root, 'packages/command-surface/src'), (file) =>
    isCommandContractSource(file),
  );
  const clientCommandMethods = readClientCommandMethods(commandContractFiles);

  const handlerTests = handlerTestDirs.flatMap((dir) =>
    walkFiles(dir, (file) => file.endsWith('.test.ts')),
  );
  const providerScenarioTests = walkFiles(providerScenarioDir, (file) => file.endsWith('.test.ts'));
  const providerScenarioSources = walkFiles(providerScenarioDir, (file) => file.endsWith('.ts'));
  const providerScenarioSupportSources = providerScenarioSources.filter(
    (file) => !file.endsWith('.test.ts'),
  );
  const handlerStats = summarizeFiles(handlerTests);
  const providerScenarioStats = summarizeFiles(providerScenarioTests);
  const providerScenarioSupportStats = summarizeFiles(providerScenarioSupportSources);
  const mockHeavyHandlerFiles = handlerTests.filter((file) =>
    fs.readFileSync(file, 'utf8').includes('vi.mock('),
  );
  const mockHeavyHandlerRows = summarizeMockHeavyHandlerFiles(root, mockHeavyHandlerFiles);
  const providerPressureRows = summarizeProviderPressure(providerScenarioSources);
  const publicCommandRows = summarizePublicCommandCoverage(
    providerScenarioTests,
    clientCommandMethods,
  );
  const missingPublicCommands = publicCommandRows.filter((command) => command.references === 0);
  const flagCoverageRows = summarizeProviderScenarioFlagCoverage(providerScenarioTests);
  const missingFlagRows = flagCoverageRows.filter((flag) => flag.references === 0);
  const excludedFlagRows = summarizeProviderScenarioFlagExclusions();
  const publicCliFlagKeys = readPublicCliFlagKeys();
  const classifiedFlagKeys = new Set([
    ...flagCoverageRows.map((flag) => flag.key),
    ...excludedFlagRows.flatMap((group) => group.keys),
  ]);
  const unclassifiedFlagKeys = [...publicCliFlagKeys].filter((key) => !classifiedFlagKeys.has(key));
  const coverage = readCoverageSummary(coverageSummary);
  const lowCoverageFiles = readLowCoverageFiles(root, coverageSummary);

  const summaryRows = [
    ['Handler unit test files', String(handlerStats.files)],
    ['Handler unit test LOC', String(handlerStats.lines)],
    ['Handler unit tests', String(handlerStats.tests)],
    ['Handler files with vi.mock', String(mockHeavyHandlerFiles.length)],
    ['Provider scenario files', String(providerScenarioStats.files)],
    ['Provider scenario LOC', String(providerScenarioStats.lines)],
    ['Provider scenario tests', String(providerScenarioStats.tests)],
    ['Provider scenario support files', String(providerScenarioSupportStats.files)],
    ['Provider scenario support LOC', String(providerScenarioSupportStats.lines)],
    ['Provider scenario / handler LOC', ratio(providerScenarioStats.lines, handlerStats.lines)],
    [
      'Public commands covered by provider-backed integration',
      `${publicCommandRows.length - missingPublicCommands.length}/${publicCommandRows.length}`,
    ],
    [
      'Public commands missing provider-backed integration coverage',
      String(missingPublicCommands.length),
    ],
    [
      'Device-observable workflow flags covered by provider-backed integration',
      `${flagCoverageRows.length - missingFlagRows.length}/${flagCoverageRows.length}`,
    ],
    [
      'Device-observable workflow flags missing provider-backed integration coverage',
      String(missingFlagRows.length),
    ],
    [
      'Public CLI flags intentionally outside provider-backed integration',
      String(excludedFlagRows.reduce((sum, group) => sum + group.keys.length, 0)),
    ],
    ['Public CLI flags unclassified by progress script', String(unclassifiedFlagKeys.length)],
  ];

  if (coverage) {
    summaryRows.push(
      ['Coverage statements', formatPercent(coverage.statements)],
      ['Coverage branches', formatPercent(coverage.branches)],
      ['Coverage functions', formatPercent(coverage.functions)],
      ['Coverage lines', formatPercent(coverage.lines)],
    );
  } else {
    summaryRows.push(['Coverage summary', 'not available; run pnpm test:coverage first']);
  }

  return {
    coverage,
    excludedFlagRows,
    flagCoverageRows,
    lowCoverageFiles,
    missingFlagRows,
    missingPublicCommands,
    mockHeavyHandlerRows,
    providerPressureRows,
    publicCommandRows,
    summaryRows,
    unclassifiedFlagKeys,
  };
}

export function buildIntegrationProgressFailures(
  progress: Pick<
    IntegrationProgressModel,
    'missingPublicCommands' | 'missingFlagRows' | 'unclassifiedFlagKeys'
  >,
): string[] {
  const failures: string[] = [];
  if (progress.missingPublicCommands.length > 0) {
    failures.push(
      `missing Provider-backed integration command coverage: ${progress.missingPublicCommands.map((row) => row.command).join(', ')}`,
    );
  }
  if (progress.missingFlagRows.length > 0) {
    failures.push(
      `missing Provider-backed integration workflow flag coverage: ${progress.missingFlagRows.map((row) => row.key).join(', ')}`,
    );
  }
  if (progress.unclassifiedFlagKeys.length > 0) {
    failures.push(`unclassified public CLI flags: ${progress.unclassifiedFlagKeys.join(', ')}`);
  }
  return failures;
}

function summarizeProviderScenarioFlagCoverage(files: readonly string[]) {
  const flagTargets: [key: string, reason: string, aliases?: string[]][] = [
    ['platform', 'selection across platform-specific provider-backed integration flows'],
    ['target', 'target-class routing such as tv/mobile/desktop'],
    ['device', 'human-readable device selection'],
    ['udid', 'Apple device selection'],
    ['serial', 'Android device selection'],
    ['iosSimulatorDeviceSet', 'iOS simulator-set scoping reaches inventory resolution'],
    ['androidDeviceAllowlist', 'Android serial allowlist reaches inventory resolution'],
    ['session', 'named session routing'],
    ['targetApp', 'doctor target app discovery without opening a session'],
    ['appGroup', 'iOS App Group container file pull through daemon runtime'],
    ['surface', 'macOS app/frontmost/desktop/menubar surfaces'],
    ['activity', 'Android explicit launch activity'],
    ['launchConsole', 'iOS simulator launch console capture'],
    ['saveScript', 'open/close replay recording output'],
    ['relaunch', 'open terminates before launch'],
    ['shutdown', 'close/disconnect shutdown behavior'],
    ['appsFilter', 'apps --all vs default filtering'],
    ['header', 'install-from-source URL headers', ['headers']],
    ['retainPaths', 'retained install-source materialization'],
    ['retentionMs', 'install-source materialization TTL'],
    ['count', 'repeated press/click/swipe/gesture tap input'],
    ['modifiers', 'keyboard shortcut modifiers delivered to the Apple runner'],
    ['pointerCount', 'one- vs two-pointer pan gesture topology'],
    ['fps', 'recording frame-rate request'],
    ['quality', 'recording quality scaling'],
    ['hideTouches', 'recording without touch overlays'],
    ['recordingScope', 'recording app vs whole-screen scope', ['scope']],
    ['intervalMs', 'repeated press interval'],
    ['delayMs', 'typing/fill delay'],
    ['recordAs', 'parameterized fill publication for recorded scripts'],
    ['keyframes', 'timed fold trajectory'],
    ['durationMs', 'scroll, gesture, and TV remote duration'],
    ['holdMs', 'press, gesture tap, and gesture pan hold duration'],
    ['jitterPx', 'press jitter'],
    ['pixels', 'scroll distance'],
    ['until', 'scroll-until-visible stop condition'],
    ['maxPasses', 'scroll-until-visible gesture budget'],
    ['doubleTap', 'double tap gesture'],
    ['clickButton', 'desktop mouse button selection', ['button']],
    ['backMode', 'explicit app/system back behavior', ['mode']],
    ['pauseMs', 'swipe and gesture tap repeat pause'],
    ['pattern', 'swipe repeat pattern'],
    ['snapshotInteractiveOnly', 'interactive snapshot/ref refresh', ['interactiveOnly']],
    ['snapshotDepth', 'scoped snapshot depth', ['depth']],
    ['snapshotScope', 'scoped snapshot capture', ['scope']],
    ['snapshotRaw', 'raw snapshot node output', ['raw']],
    ['out', 'artifact output path plumbing'],
    ['overlayRefs', 'screenshot ref overlay annotation'],
    ['screenshotFullscreen', 'screenshot full-screen capture mode'],
    ['screenshotScale', 'screenshot proportional scaling post-processing'],
    ['screenshotNoStabilize', 'screenshot stabilization opt-out', ['stabilize']],
    ['restart', 'logs clear --restart workflow'],
    ['networkInclude', 'network dump include modes', ['include']],
    ['noRecord', 'action recording suppression'],
    ['record', 'repair-segment observation-only recording opt-in (ADR 0012)'],
    ['replayUpdate', 'retired --update no-op replays without rewriting (ADR 0012)', ['update']],
    ['replayEnv', 'replay/test variable injection', ['env']],
    ['replayFrom', 'replay resume skips completed steps (ADR 0012)', ['resumeFrom']],
    ['replayPlanDigest', 'replay resume plan-digest preflight binding', ['resumePlanDigest']],
    ['replayKeepSession', 'native replay terminal-close suppression', ['keepSession']],
    ['failFast', 'test suite stops after first failure'],
    ['timeoutMs', 'wait/test timeout flags'],
    ['retries', 'test suite retry budget flows through request path'],
    ['artifactsDir', 'test artifact root'],
    ['steps', 'batch inline steps'],
    ['batchOnError', 'batch stop-on-error policy', ['onError']],
    ['batchMaxSteps', 'batch max-step guard', ['maxSteps']],
    ['findFirst', 'find first disambiguation'],
    ['findLast', 'find last disambiguation'],
    ['verify', 'descriptor post-action evidence capture'],
    ['settle', 'descriptor post-action settled-diff observation'],
    ['settleQuietMs', 'settle quiet-window tuning'],
    ['postGestureStabilization', 'scroll movement check and stabilization wait opt-out'],
  ];
  const sources = files.map((file) => fs.readFileSync(file, 'utf8')).join('\n');
  return flagTargets.map(([key, reason, aliases = []]) => {
    const references = [key, ...aliases].reduce(
      (count, candidate) => count + countFlagReferences(sources, candidate),
      0,
    );
    return { key, reason, references };
  });
}

function countFlagReferences(text: string, key: string): number {
  const escaped = key.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
  return text.match(new RegExp(`\\b${escaped}\\s*:`, 'g'))?.length ?? 0;
}

function summarizeProviderScenarioFlagExclusions() {
  return [
    {
      name: 'config, output, diagnostics, and transport',
      owner: 'args/CLI transport/auth tests',
      keys: [
        'config',
        'remoteConfig',
        'stateDir',
        'daemonBaseUrl',
        'daemonAuthToken',
        'daemonTransport',
        'daemonServerMode',
        'remote',
        'tenant',
        'sessionIsolation',
        'runId',
        'leaseId',
        'leaseBackend',
        'json',
        'help',
        'version',
        'verbose',
        'cost',
        'responseLevel',
      ],
    },
    {
      name: 'remote connection and session-lock policy',
      owner: 'connection/runtime/request policy tests',
      keys: [
        'force',
        'forget',
        'disconnectAll',
        'noLogin',
        'sessionLock',
        'vendor',
        'maxMinutes',
        'maxUsd',
        'appUrl',
        'needs',
        'showViewer',
        'live',
        'form',
      ],
    },
    {
      // The device spec is honoured by a backend in front of the daemon; the daemon only refuses it.
      name: 'proxy lease device spec',
      owner: 'proxy allocate-by-spec, request-router refusal, and lease-scope tests',
      keys: LEASE_DEVICE_SPEC_KEYS,
    },
    {
      // The label reaches only the iOS runner's button choice, which needs a live system alert.
      name: 'alert button label',
      owner: 'runner alert XCTests, daemon alert handler, and script round-trip tests',
      keys: ['label'],
    },
    {
      // `takeover hold` rides the admitted lease RPC, so no provider scenario reaches it.
      name: 'takeover lease hold',
      owner: 'takeover command tests',
      keys: ['reason', 'ttlMs'],
    },
    {
      name: 'cloud artifact provider lookup',
      owner:
        'cloud provider profile, artifact provider, CLI output, and cloud WebDriver provider scenario tests',
      keys: [
        'provider',
        'providerSessionId',
        'providerApp',
        'providerOsVersion',
        'providerDeviceType',
        'providerProject',
        'providerBuild',
        'providerSessionName',
        'providerDeviceOrientation',
        'providerGeoLocation',
        'providerTimezone',
        'providerAppiumVersion',
        'providerLanguage',
        'providerLocale',
        'providerNetworkProfile',
        'providerCustomNetwork',
        'providerNoResignApp',
        'providerNetworkLogs',
        'providerNetworkHosts',
        'providerEgressHosts',
        'awsProjectArn',
        'awsDeviceArn',
        'awsAppArn',
        'awsRegion',
        'awsInteractionMode',
      ],
    },
    {
      name: 'Metro and React Native runtime preparation',
      owner: 'Metro companion integration and parser tests',
      keys: [
        'metroHost',
        'metroPort',
        'metroReverse',
        'metroProjectRoot',
        'metroKind',
        'metroPublicBaseUrl',
        'metroProxyBaseUrl',
        'metroBearerToken',
        'metroPreparePort',
        'metroListenHost',
        'metroStatusHost',
        'metroStartupTimeoutMs',
        'metroProbeTimeoutMs',
        'metroRuntimeFile',
        'metroNoReuseExisting',
        'metroNoInstallDeps',
        'bundleUrl',
        'launchUrl',
      ],
    },
    {
      name: 'host-only iOS simulator runner cache preparation',
      owner: 'runner artifact, prepare handler, and fresh request lock-planning tests',
      keys: ['prepareBuildOnly'],
    },
    {
      name: 'Apple launch and perf artifact options',
      owner: 'iOS platform, observability command, and parser tests',
      keys: [
        'kind',
        'launchArgs',
        'perfTemplate',
        'iosXctestrunFile',
        'iosXctestDerivedDataPath',
        'iosXctestEnvDir',
      ],
    },
    {
      name: 'parser/client-only command flags',
      owner: 'args, CLI, build, debug-symbols, debug-crashes, screenshot-diff, and batch tests',
      keys: [
        'artifact',
        'dsym',
        'match',
        'limit',
        'snapshotDiff',
        'snapshotForceFull',
        'baseline',
        'threshold',
        'reporter',
        'reportJunit',
        'replayMaestro',
        'recordVideo',
        'shardAll',
        'shardSplit',
        'searchPath',
        'builder',
        'scheme',
        'configuration',
        'xcodeVersion',
        'maxBuildMinutes',
        'buildKeyEnv',
        'sendSource',
        'sendFile',
        'buildEnv',
        'stepsFile',
        'textStdin',
        'proxyHost',
        'proxyPort',
        'publicOrigin',
        'mcpStructured',
        'stale',
      ],
    },
    {
      name: 'daemon lifecycle control',
      owner: 'daemon CLI lifecycle tests',
      keys: ['clean'],
    },
    {
      name: 'platform boot fallback without provider seam',
      owner: 'handler and Android platform unit tests',
      keys: ['headless', 'testIme'],
    },
    {
      // Provider inventory never picks, so no provider-backed flow can observe this flag.
      name: 'local boot tie-break',
      owner: 'device-selection resolver and boot handler unit tests',
      keys: ['pick'],
    },
    {
      name: 'open snapshot opt-out',
      owner: 'daemon session-open-snapshot lifecycle unit tests',
      keys: ['snapshot'],
    },
    {
      name: 'session close app-keep opt-out',
      owner: 'daemon session-close keep-app unit tests',
      keys: ['keepApp'],
    },
    {
      // Contention is this daemon's session store and this host's device-claim files. A
      // provider scenario allocates a device of its own, so no provider-backed flow can be
      // refused as busy and there is nothing for a scenario lane to observe.
      name: 'local device contention waiting',
      owner: 'daemon session-open contention unit tests',
      keys: ['waitMs'],
    },
    {
      // A provider scenario has no XCTest runner capture to select, so these stay on the owner's tests.
      name: 'Apple simulator screenshot rendering options',
      owner: 'iOS platform and screenshot-diff runtime tests',
      keys: [
        'screenshotNormalizeStatusBar',
        'screenshotPixelDensity',
        'screenshotScreenMask',
        'screenshotCaptureBackend',
      ],
    },
    {
      // Reading accessibility custom actions has no provider-scenario surface:
      // the values come from the private AX client inside the runner process,
      // and the fake runner derives its behavior from fixture tables that
      // cannot fabricate them. Covered instead by the runner's XCTest unit
      // bundle (option→backend-pin projection, node carry, coverage counting
      // and disclosure) plus TS presentation and quality-verdict tests.
      name: 'Apple simulator private-AX capture options',
      owner: 'runner XCTest unit, snapshot-lines, and snapshot-quality tests',
      keys: ['snapshotCustomActions'],
    },
    {
      // Observe-only capture is admitted only for a local iOS runner session; provider-owned
      // sessions refuse it before capture, so no provider scenario can reach the observed path.
      name: 'local iOS observe-only snapshot',
      owner: 'Apple interactor observe-only and runner XCTest dispatch tests',
      keys: ['snapshotObserveOnly'],
    },
    {
      // The crop is daemon-level post-processing: the platform write happens first, then the
      // daemon crops the PNG against a fresh snapshot whose pixel/tree identity the fake
      // provider scenario fixtures cannot fabricate. Covered instead by the daemon crop-leaf
      // unit tests and the live device verification in the feature's PR evidence.
      name: 'daemon screenshot selector crop',
      owner: 'daemon screenshot-crop unit and live device verification',
      keys: ['screenshotCropOn'],
    },
  ];
}

function readPublicCliFlagKeys() {
  return new Set(
    getFlagDefinitions()
      .filter((definition) => definition.names.some((name) => name.startsWith('-')))
      .map((definition) => definition.key),
  );
}

function isCommandContractSource(file: string): boolean {
  return (
    file.endsWith('.ts') &&
    !file.endsWith('.test.ts') &&
    !file.includes(`${path.sep}__tests__${path.sep}`)
  );
}

function summarizeFiles(files: readonly string[]) {
  let lines = 0;
  let tests = 0;
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    lines += text.split('\n').length;
    tests += countTestDeclarations(text);
  }
  return { files: files.length, lines, tests };
}

function summarizeMockHeavyHandlerFiles(root: string, files: readonly string[]) {
  return files
    .map((file) => {
      const text = fs.readFileSync(file, 'utf8');
      return {
        file: path.relative(root, file),
        lines: text.split('\n').length,
        tests: countTestDeclarations(text),
      };
    })
    .sort((a, b) => b.lines - a.lines)
    .slice(0, 12);
}

function summarizeProviderPressure(files: readonly string[]) {
  const surfaces = [
    {
      name: 'Android ADB provider',
      pattern:
        /\bAndroidAdbProvider\b|\bandroidAdbProvider\b|\badbProvider\b|\badb\.(?:exec|installer|puller|portReverse)\b/g,
    },
    {
      name: 'Apple runner provider',
      pattern: /\bAppleRunnerProvider\b|\bappleRunnerProvider\b|\b(?:ios|macos|tvos)\.runner\b/g,
    },
    {
      name: 'Apple simctl/devicectl provider',
      pattern: /\bsimctl\b|\bdevicectl\b|\brunXcrun\b|\bsimctl\s*:|\bdevicectl\s*:/g,
    },
    {
      name: 'Apple macOS helper provider',
      pattern: /\bmacos-helper\b|\bagent-device-macos-helper\b|\bmacosHelper\s*:/g,
    },
    {
      name: 'Apple macOS host provider',
      pattern:
        /\bmacos-host\b|\bmacosHost\s*:|\bAppleMacOsHostProvider\b|\bopenBundle\b|\bopenTarget\b|\breadClipboard\b|\bwriteClipboard\b|\breadDarkMode\b|\bsetDarkMode\b|\blistApps\b/g,
    },
    {
      name: 'Apple generic host-tool provider',
      pattern: buildAppleGenericHostToolPattern(),
    },
    {
      name: 'Linux semantic desktop provider',
      pattern: /\bdesktop\b|\bopenTarget\b|\bcloseApp\b/g,
    },
    {
      name: 'Linux semantic accessibility/clipboard/screenshot provider',
      pattern:
        /\baccessibility\b|\bcaptureTree\b|\bclipboard\b|\breadText\b|\bwriteText\b|\bscreenshot\b|\bcapture\s*:/g,
    },
    {
      name: 'Linux semantic input provider',
      pattern: /\bLinuxInputProvider\b|\bprovider\.input\b|\binput\s*:|\['input'/g,
    },
    {
      name: 'Linux generic tool provider',
      pattern:
        /\bLinuxToolProvider\b|\blinuxToolProvider\b|\brunCommand\b|\bwhichCommand\b|\bxdotool\b|\bydotool\b|\bxclip\b|\bscrot\b|\bgrim\b|\bwmctrl\b|\bpkill\b/g,
    },
    {
      name: 'Web semantic provider',
      pattern:
        /\bWebProvider\b|\bwebProvider\b|\bwithWebProvider\b|\bresolveWebProvider\b|\['web'/g,
    },
    {
      name: 'Recording provider',
      pattern: /\bRecordingProvider\b|\brecordingProvider\b|\bstartRecording\b/g,
    },
  ];

  return surfaces
    .map((surface) => ({ name: surface.name, ...countSurfaceReferences(files, surface.pattern) }))
    .filter((surface) => surface.references > 0);
}

function buildAppleGenericHostToolPattern(): RegExp {
  const hostTools = [
    'xcrun',
    'open',
    'pbcopy',
    'pbpaste',
    'plutil',
    'osascript',
    'swift',
    'codesign',
    'mdfind',
    'ps',
    'pkill',
  ].join('|');
  return new RegExp(
    [
      String.raw`\brunAppleToolCommand\b`,
      String.raw`\brunCommand\s*\(\s*['"](?:${hostTools})['"]`,
      String.raw`\bassertFlatToolCall\([^,\n]+,\s*\[\s*['"](?:${hostTools})['"]`,
      String.raw`\bcalls\.push\(\[\s*['"](?:${hostTools})['"]`,
    ].join('|'),
    'g',
  );
}

function countSurfaceReferences(files: readonly string[], pattern: RegExp) {
  let references = 0;
  let filesWithReferences = 0;
  for (const file of files) {
    const matches = countPatternReferences(fs.readFileSync(file, 'utf8'), pattern);
    references += matches;
    filesWithReferences += matches > 0 ? 1 : 0;
  }
  return { references, files: filesWithReferences };
}

function countPatternReferences(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0;
}

function summarizePublicCommandCoverage(
  files: readonly string[],
  clientCommandMethods: ReadonlyMap<string, string>,
) {
  const publicCommands = readPublicCommands();
  const commandRefsByFile = files.map((file) => ({
    file,
    commands: extractProviderScenarioCommandReferences(
      fs.readFileSync(file, 'utf8'),
      clientCommandMethods,
    ),
  }));

  return publicCommands.map((command) => {
    let references = 0;
    let filesWithReferences = 0;
    for (const file of commandRefsByFile) {
      const count = file.commands.filter((candidate) => candidate === command).length;
      references += count;
      if (count > 0) filesWithReferences += 1;
    }
    return { command, references, files: filesWithReferences };
  });
}

function readPublicCommands() {
  const metadataNames = new Set(listCommandMetadata().map((metadata) => metadata.name));
  return Object.values(PUBLIC_COMMANDS)
    .map((name) => {
      if (!metadataNames.has(name)) {
        throw new Error(`Missing command metadata for public command: ${name}`);
      }
      return name;
    })
    .sort();
}

function readClientCommandMethods(commandContractFiles: readonly string[]): Map<string, string> {
  const commands = new Map<string, string>();
  for (const file of commandContractFiles) {
    const text = fs.readFileSync(file, 'utf8');
    for (const block of readCommandContractBlocks(text)) {
      for (const method of block.source.matchAll(
        /\bclient\.([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)\s*\(/g,
      )) {
        commands.set(`${method[1]}.${method[2]}`, block.name);
      }
    }
  }
  return commands;
}

function readCommandContractBlocks(text: string): { name: string; source: string }[] {
  const constants = new Map<string, string>();
  for (const match of text.matchAll(/\bconst\s+([A-Z0-9_]+)\s*=\s*['"]([^'"]+)['"]/g)) {
    constants.set(match[1]!, match[2]!);
  }
  const nameOf = (token: string): string | undefined =>
    token.match(/^['"]([^'"]+)['"]$/)?.[1] ?? constants.get(token);

  const starts = [
    ...text.matchAll(
      /define(?:Parameterless)?CommandFacet\(\s*\{[\s\S]*?\bname:\s*([A-Za-z0-9_]+|['"][^'"]+['"])/g,
    ),
    ...text.matchAll(/defineFieldCommand\(\s*(['"][^'"]+['"])/g),
    ...text.matchAll(/defineCommand\(\s*\{[\s\S]*?\bname:\s*(['"][^'"]+['"])/g),
  ]
    .flatMap((match) => {
      const name = nameOf(match[1]!);
      return name ? [{ index: match.index ?? 0, name }] : [];
    })
    .sort((a, b) => a.index - b.index);

  return starts.map((start, index) => {
    const end = starts[index + 1]?.index ?? text.length;
    return {
      name: start.name,
      source: text.slice(start.index, end),
    };
  });
}

function extractProviderScenarioCommandReferences(
  text: string,
  clientCommandMethods: ReadonlyMap<string, string>,
): string[] {
  return [
    ...extractLiteralCommandReferences(text),
    ...extractClientCommandReferences(text, clientCommandMethods),
  ];
}

function extractLiteralCommandReferences(text: string): string[] {
  const commands: string[] = [];
  for (const match of text.matchAll(
    /\bcommand:\s*['"]([^'"]+)['"]|\.callCommand\(\s*['"]([^'"]+)['"]/g,
  )) {
    const command = match[1] ?? match[2];
    if (command) commands.push(command);
  }
  return commands;
}

function extractClientCommandReferences(
  text: string,
  clientCommandMethods: ReadonlyMap<string, string>,
): string[] {
  const commands: string[] = [];
  for (const [method, command] of clientCommandMethods) {
    const escapedMethod = method.replace('.', String.raw`\.`);
    const matches = countPatternReferences(text, new RegExp(`\\.${escapedMethod}\\s*\\(`, 'g'));
    for (let index = 0; index < matches; index += 1) commands.push(command);
  }
  return commands;
}

function countTestDeclarations(text: string): number {
  return [...text.matchAll(/(?:^|[^\w.])test\(/g)].length;
}

function readCoverageSummary(coverageSummary: string) {
  const total = readCoverageSummaryJson(coverageSummary)?.total;
  if (!total) return null;
  return {
    statements: readCoveragePercent(total, 'statements'),
    branches: readCoveragePercent(total, 'branches'),
    functions: readCoveragePercent(total, 'functions'),
    lines: readCoveragePercent(total, 'lines'),
  };
}

function readLowCoverageFiles(root: string, coverageSummary: string) {
  const summary = readCoverageSummaryJson(coverageSummary);
  if (!summary) return [];
  return Object.entries(summary)
    .filter(([file]) => file !== 'total')
    .map(([file, value]) => readLowCoverageFile(root, file, value))
    .filter((file) => file.statementTotal >= 10 && file.statementPercent < 60)
    .sort((a, b) => b.missingStatements - a.missingStatements)
    .slice(0, 10);
}

function readCoverageSummaryJson(coverageSummary: string): CoverageSummaryJson | null {
  if (!fs.existsSync(coverageSummary)) return null;
  return JSON.parse(fs.readFileSync(coverageSummary, 'utf8'));
}

function readCoveragePercent(total: CoverageSummaryEntry, key: CoverageMetricKey): number {
  return Number((total[key] ?? EMPTY_COVERAGE_METRIC).pct);
}

function readLowCoverageFile(root: string, file: string, value: CoverageSummaryEntry) {
  const statements = value.statements ?? EMPTY_STATEMENT_COVERAGE;
  const statementTotal = Number(statements.total);
  const statementCovered = Number(statements.covered);
  return {
    file: path.relative(root, file),
    statementPercent: Number(statements.pct),
    statementTotal,
    missingStatements: statementTotal - statementCovered,
  };
}

function ratio(numerator: number, denominator: number): string {
  if (denominator === 0) return 'n/a';
  return `${((numerator / denominator) * 100).toFixed(1)}%`;
}

export function formatPercent(value: number): string {
  return `${value.toFixed(2)}%`;
}
