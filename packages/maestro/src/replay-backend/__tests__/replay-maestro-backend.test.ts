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
// classified as device-free would run unlocked. Every case keeps a static appId.
test.each([
  ['script steps', ['- evalScript: ${output.value = "ok"}', '- runScript: ./setup.js'], false],
  ['a value assertion', ['- assertTrue: ${true}'], false],
  [
    'a platform-conditioned inline flow',
    ['- runFlow:', '    when:', '      platform: iOS', '    commands:', '      - evalScript: ${1}'],
    false,
  ],
  [
    'a repeated script',
    ['- repeat:', '    times: 2', '    commands:', '      - evalScript: ${1}'],
    false,
  ],
  ['a launch', ['- evalScript: ${1}', '- launchApp'], true],
  ['a nested tap', ['- retry:', '    commands:', '      - tapOn: Buy'], true],
  [
    'a visibility condition',
    ['- runFlow:', '    when:', '      visible: Buy', '    commands:', '      - evalScript: ${1}'],
    true,
  ],
  ['an included file', ['- runFlow: ./login.yaml'], true],
  ['a device step in a hook', ['onFlowStart:', '  - launchApp', '---', '- evalScript: ${1}'], true],
])('inspectSource reports whether %s needs a device', (_name, lines, needsDevice) => {
  const header = lines.includes('---')
    ? ['appId: com.example.app']
    : ['appId: com.example.app', '---'];
  const inspection = maestroBackend.inspectSource(
    [...header, ...lines].join('\n'),
    '/flows/flow.yaml',
  );
  expect(inspection.needsDevice).toBe(needsDevice);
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
