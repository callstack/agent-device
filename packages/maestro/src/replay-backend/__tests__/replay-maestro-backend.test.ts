import { expect, test } from 'vitest';
import type { ReplayBackendHost } from '@agent-device/contracts/replay-backend';
import { maestroReplayBackendPlugin } from '../replay-maestro-backend.ts';

// The backend adapter maps the host's capability vocabulary onto the engine's façade. The hosts
// that consume it (source discovery, request device binding, `replay export`, the replay command)
// each test the behavior through the registry; what is pinned here is the adapter's own mapping.
// None of these capabilities reach host services, so the host is never called.
const unusedHost: ReplayBackendHost = {
  runCommand: async () => {
    throw new Error('Unexpected subprocess');
  },
  emitDiagnostic: () => {
    throw new Error('host unused');
  },
  registerSensitiveValue: () => {
    throw new Error('host unused');
  },
  appendTraceEvent: () => {
    throw new Error('host unused');
  },
  buildBuiltinVars: () => {
    throw new Error('host unused');
  },
  readScriptSourceFile: () => {
    throw new Error('host unused');
  },
  readSnapshotClickabilityEvidence: () => undefined,
  assertSnapshotScreenOrigin: () => Promise.reject(new Error('host unused')),
  scriptSourceRequiredMessage: '',
  resolveTargetDevice: () => Promise.reject(new Error('host unused')),
  requestSignal: () => undefined,
  buildActionFailureResponse: () => Promise.reject(new Error('host unused')),
};
const maestroBackend = maestroReplayBackendPlugin.create(unusedHost);

test('inspectSource reports the flow title and static app target', () => {
  const inspection = maestroBackend.inspectSource(
    ['appId: com.example.app', 'name: Checkout', '---', '- launchApp'].join('\n'),
    '/flows/checkout.yaml',
  );
  expect(inspection).toEqual({
    title: 'Checkout',
    appTarget: 'com.example.app',
    needsDevice: true,
  });
});

// Request binding locks no device for a flow that declares it needs none, so a device step
// classified as device-free would run unlocked. Every case runs as an iOS request whose bundle
// carries the files below, and keeps a static appId.
const BUNDLED_FLOWS: Record<string, string> = {
  '/flows/setup.yaml': 'appId: com.example.app\n---\n- evalScript: ${1}\n',
  '/flows/login.yaml': 'appId: com.example.app\n---\n- launchApp\n',
};
const ANDROID_LAUNCH = [
  '- runFlow:',
  '    when:',
  '      platform: Android',
  '    commands:',
  '      - launchApp',
  '- assertTrue: ${true}',
];

function inspectFlow(lines: string[], platform: 'ios' | 'android' | undefined) {
  const header = lines.includes('---')
    ? ['appId: com.example.app']
    : ['appId: com.example.app', '---'];
  return maestroBackend.inspectSource([...header, ...lines].join('\n'), '/flows/flow.yaml', {
    platform,
    readSource: (resolvedPath) => BUNDLED_FLOWS[resolvedPath],
  });
}

test.each([
  ['script steps', ['- evalScript: ${output.value = "ok"}', '- runScript: ./setup.js'], false],
  ['a value assertion', ['- assertTrue: ${true}'], false],
  ['a branch another platform omits', ANDROID_LAUNCH, false],
  [
    'a branch a constant condition omits',
    ['- runFlow:', '    when:', '      true: false', '    commands:', '      - launchApp'],
    false,
  ],
  [
    'a repeated script',
    ['- repeat:', '    times: 2', '    commands:', '      - evalScript: ${1}'],
    false,
  ],
  ['a bundled script-only include', ['- runFlow: ./setup.yaml'], false],
  ['a launch', ['- evalScript: ${1}', '- launchApp'], true],
  ['a nested tap', ['- retry:', '    commands:', '      - tapOn: Buy'], true],
  [
    'a visibility condition',
    ['- runFlow:', '    when:', '      visible: Buy', '    commands:', '      - evalScript: ${1}'],
    true,
  ],
  ['a bundled include that launches', ['- runFlow: ./login.yaml'], true],
  ['an include the request did not carry', ['- runFlow: ./missing.yaml'], true],
  [
    // The request's env overrides flow env, so `RUN_LAUNCH=true` on the replay enables the launch.
    'a branch whose condition reads a flow-env default the request can override',
    [
      'env:',
      '  RUN_LAUNCH: false',
      '---',
      '- runFlow:',
      '    when:',
      '      true: ${RUN_LAUNCH}',
      '    commands:',
      '      - launchApp',
    ],
    true,
  ],
  [
    'an include whose path is a flow-env default the request can override',
    ['env:', '  FLOW: ./setup.yaml', '---', '- runFlow: ${FLOW}'],
    true,
  ],
  ['an include path that does not resolve', ['- runFlow: ${FLOW}.yaml'], true],
  ['a device step in a hook', ['onFlowStart:', '  - launchApp', '---', '- evalScript: ${1}'], true],
])('inspectSource reports whether %s needs a device', (_name, lines, needsDevice) => {
  expect(inspectFlow(lines, 'ios').needsDevice).toBe(needsDevice);
});

test('a platform-guarded branch counts on its own platform, and when the platform is unknown', () => {
  expect(inspectFlow(ANDROID_LAUNCH, 'android').needsDevice).toBe(true);
  expect(inspectFlow(ANDROID_LAUNCH, undefined).needsDevice).toBe(true);
});

test('inspectSource without a request counts includes as device steps', () => {
  const source = ['appId: com.example.app', '---', '- runFlow: ./setup.yaml'].join('\n');
  expect(maestroBackend.inspectSource(source, '/flows/flow.yaml').needsDevice).toBe(true);
});

test('collectSourceFiles expands runFlow includes through the reader it is given', () => {
  const includes: Record<string, string> = {
    '/flows/login.yaml': ['appId: com.example.app', '---', '- launchApp'].join('\n'),
  };
  const files = maestroBackend.collectSourceFiles({
    entryPath: '/flows/main.yaml',
    entrySource: [
      'appId: com.example.app',
      '---',
      '- launchApp',
      '- runFlow:',
      '    file: ./login.yaml',
    ].join('\n'),
    readSource: (path) => includes[path],
  });
  expect(Object.keys(files)).toEqual(['/flows/main.yaml', '/flows/login.yaml']);
});

test('exportReplayScript converts actions to Maestro YAML and reports its warnings', () => {
  const result = maestroBackend.exportReplayScript(
    [{ command: 'open', positionals: ['com.example.app'], ts: 0, flags: {} }],
    {},
  );
  expect(result.yaml).toContain('com.example.app');
  expect(result.warnings).toEqual([]);
});
