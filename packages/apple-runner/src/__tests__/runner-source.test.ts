import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { onTestFinished, test } from 'vitest';
import {
  computeRunnerSourceFingerprint,
  resolveAppleRunnerProjectPath,
  resolveAppleRunnerSourceRoot,
  resolveAppleSnapshotPresentationSourceRoot,
} from '../runner-source.ts';
import { mkdtempForTestSync } from './tmp-dir.ts';

test('resolveAppleRunnerSourceRoot prefers checkout source over packaged source', () => {
  const root = makeTempRoot();
  const checkoutSource = path.join(root, 'apple', 'runner', 'AgentDeviceRunner');
  const packagedSource = path.join(root, 'dist', 'apple', 'runner', 'AgentDeviceRunner');
  fs.mkdirSync(path.join(checkoutSource, 'AgentDeviceRunner.xcodeproj'), { recursive: true });
  fs.mkdirSync(path.join(packagedSource, 'AgentDeviceRunner.xcodeproj'), { recursive: true });

  assert.equal(resolveAppleRunnerSourceRoot(root), checkoutSource);
  assert.equal(
    resolveAppleRunnerProjectPath(root),
    path.join(checkoutSource, 'AgentDeviceRunner.xcodeproj'),
  );
});

test('resolveAppleRunnerSourceRoot falls back to packaged source', () => {
  const root = makeTempRoot();
  const packagedSource = path.join(root, 'dist', 'apple', 'runner', 'AgentDeviceRunner');
  fs.mkdirSync(path.join(packagedSource, 'AgentDeviceRunner.xcodeproj'), { recursive: true });

  assert.equal(resolveAppleRunnerSourceRoot(root), packagedSource);
  assert.equal(
    resolveAppleRunnerProjectPath(root),
    path.join(packagedSource, 'AgentDeviceRunner.xcodeproj'),
  );
});

test('resolveAppleSnapshotPresentationSourceRoot prefers checkout source over packaged source', () => {
  const root = makeTempRoot();
  const checkoutSource = path.join(root, 'apple', 'snapshot-presentation');
  const packagedSource = path.join(root, 'dist', 'apple', 'snapshot-presentation');
  fs.mkdirSync(checkoutSource, { recursive: true });
  fs.mkdirSync(packagedSource, { recursive: true });

  assert.equal(resolveAppleSnapshotPresentationSourceRoot(root), checkoutSource);
});

test('resolveAppleSnapshotPresentationSourceRoot falls back to packaged source', () => {
  const root = makeTempRoot();
  const packagedSource = path.join(root, 'dist', 'apple', 'snapshot-presentation');
  fs.mkdirSync(packagedSource, { recursive: true });

  assert.equal(resolveAppleSnapshotPresentationSourceRoot(root), packagedSource);
});

test.for(['snapshot-bridge/ForegroundApplicationGeometry.h', 'simulator-input/SimulatorHID.h'])(
  'runner fingerprint covers shared %s',
  (file) => {
    const root = makeTempRoot();
    fs.mkdirSync(path.join(root, 'apple', 'runner', 'AgentDeviceRunner'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'apple', 'runner', 'AgentDeviceRunner', 'Runner.swift'),
      'runner\n',
    );
    const header = path.join(root, 'apple', file);
    fs.mkdirSync(path.dirname(header), { recursive: true });
    fs.writeFileSync(header, '#pragma once\n');

    const before = computeRunnerSourceFingerprint(root);
    fs.writeFileSync(header, '#pragma once\n// changed\n');

    assert.notEqual(computeRunnerSourceFingerprint(root), before);
  },
);

test('computeRunnerSourceFingerprint covers the snapshot bridge reader the runner compiles, not the guest server', () => {
  const root = makeTempRoot();
  fs.mkdirSync(path.join(root, 'apple', 'runner', 'AgentDeviceRunner'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'apple', 'runner', 'AgentDeviceRunner', 'Runner.swift'),
    'runner\n',
  );
  const bridgeRoot = path.join(root, 'apple', 'snapshot-bridge');
  fs.mkdirSync(bridgeRoot, { recursive: true });
  const reader = path.join(bridgeRoot, 'SnapshotBridgeRequest.m');
  const guestServer = path.join(bridgeRoot, 'SnapshotBridge.m');
  fs.writeFileSync(reader, 'reader-one\n');
  fs.writeFileSync(guestServer, 'server-one\n');

  const before = computeRunnerSourceFingerprint(root);
  fs.writeFileSync(guestServer, 'server-one\n// changed\n');
  assert.equal(computeRunnerSourceFingerprint(root), before);
  fs.writeFileSync(reader, 'reader-one\n// changed\n');
  assert.notEqual(computeRunnerSourceFingerprint(root), before);
});

test('computeRunnerSourceFingerprint covers the shared snapshot presentation sources', () => {
  const root = makeTempRoot();
  fs.mkdirSync(path.join(root, 'apple', 'runner', 'AgentDeviceRunner'), { recursive: true });
  fs.mkdirSync(path.join(root, 'apple', 'snapshot-presentation', 'Sources'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'apple', 'runner', 'AgentDeviceRunner', 'Runner.swift'),
    'runner\n',
  );
  const sharedSource = path.join(
    root,
    'apple',
    'snapshot-presentation',
    'Sources',
    'Presentation.swift',
  );
  fs.writeFileSync(sharedSource, 'shared-one\n');

  const before = computeRunnerSourceFingerprint(root);
  fs.writeFileSync(sharedSource, 'shared-two-changed\n');

  assert.notEqual(computeRunnerSourceFingerprint(root), before);
});

test('computeRunnerSourceFingerprint ignores development-only SwiftPM trees but keeps runner unit tests', () => {
  const root = makeTempRoot();
  const runnerRoot = path.join(root, 'apple', 'runner', 'AgentDeviceRunner');
  const runnerUnitTest = path.join(
    runnerRoot,
    'AgentDeviceRunnerUITests',
    'UnitTests',
    'Invariant.swift',
  );
  const sharedRoot = path.join(root, 'apple', 'snapshot-presentation');
  fs.mkdirSync(path.dirname(runnerUnitTest), { recursive: true });
  fs.mkdirSync(path.join(sharedRoot, 'Sources'), { recursive: true });
  fs.writeFileSync(path.join(runnerRoot, 'Runner.swift'), 'runner\n');
  fs.writeFileSync(runnerUnitTest, 'unit-one\n');
  fs.writeFileSync(path.join(sharedRoot, 'Sources', 'Presentation.swift'), 'shared\n');

  for (const directory of IGNORED_SOURCE_DIRECTORY_NAMES) {
    const file = path.join(sharedRoot, directory, 'Ignored.swift');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'ignored-one\n');
  }

  const before = computeRunnerSourceFingerprint(root);
  for (const directory of IGNORED_SOURCE_DIRECTORY_NAMES) {
    fs.writeFileSync(path.join(sharedRoot, directory, 'Ignored.swift'), 'ignored-two-changed\n');
  }
  const afterIgnoredChanges = computeRunnerSourceFingerprint(root);
  assert.equal(afterIgnoredChanges, before);

  fs.writeFileSync(runnerUnitTest, 'unit-two-changed\n');

  assert.notEqual(computeRunnerSourceFingerprint(root), afterIgnoredChanges);
});

test('computeRunnerSourceFingerprint covers Xcode project, scheme, and workspace files', () => {
  const root = makeTempRoot();
  const projectRoot = path.join(root, 'apple', 'runner', 'AgentDeviceRunner');
  const projectPackage = path.join(projectRoot, 'AgentDeviceRunner.xcodeproj');
  const scheme = path.join(
    projectPackage,
    'xcshareddata',
    'xcschemes',
    'AgentDeviceRunner.xcscheme',
  );
  const workspaceData = path.join(
    projectPackage,
    'project.xcworkspace',
    'contents.xcworkspacedata',
  );
  const pbxproj = path.join(projectPackage, 'project.pbxproj');
  fs.mkdirSync(path.dirname(scheme), { recursive: true });
  fs.mkdirSync(path.dirname(workspaceData), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, 'Runner.swift'), 'runner\n');
  fs.writeFileSync(pbxproj, '// Begin project\n');
  fs.writeFileSync(scheme, '<Scheme/>\n');
  fs.writeFileSync(workspaceData, '<Workspace/>\n');

  const before = computeRunnerSourceFingerprint(root);

  fs.writeFileSync(pbxproj, '// Begin project\n// membership changed\n');
  const afterPbxproj = computeRunnerSourceFingerprint(root);
  assert.notEqual(afterPbxproj, before);

  fs.writeFileSync(scheme, `<Scheme testableReference="changed"/>\n`);
  const afterScheme = computeRunnerSourceFingerprint(root);
  assert.notEqual(afterScheme, afterPbxproj);

  fs.writeFileSync(workspaceData, `<Workspace data="changed"/>\n`);
  assert.notEqual(computeRunnerSourceFingerprint(root), afterScheme);
});

test('computeRunnerSourceFingerprint ignores per-user Xcode state', () => {
  const root = makeTempRoot();
  const projectPackage = path.join(
    root,
    'apple',
    'runner',
    'AgentDeviceRunner',
    'AgentDeviceRunner.xcodeproj',
  );
  const userScheme = path.join(
    projectPackage,
    'xcuserdata',
    'someone.xcuserdatad',
    'xcschemes',
    'AgentDeviceRunner.xcscheme',
  );
  fs.mkdirSync(path.dirname(userScheme), { recursive: true });
  fs.writeFileSync(path.join(projectPackage, 'project.pbxproj'), '// project\n');
  fs.writeFileSync(userScheme, '<Scheme/>\n');

  const before = computeRunnerSourceFingerprint(root);
  fs.writeFileSync(userScheme, `<Scheme state="dirty"/>\n`);
  fs.writeFileSync(path.join(projectPackage, '.DS_Store'), 'finder\n');
  fs.writeFileSync(path.join(projectPackage, 'Workspace.xcuserstate'), 'xcode-user-state\n');

  assert.equal(computeRunnerSourceFingerprint(root), before);
});

const IGNORED_SOURCE_DIRECTORY_NAMES = [
  'Tests',
  'SnapshotPresentationConformance',
  '.build',
  '.swiftpm',
  'xcuserdata',
];

test('release and installed runner fingerprints identify the same packaged sources', () => {
  const root = makeTempRoot();
  for (const directory of [
    'dist/apple/runner/AgentDeviceRunner',
    'dist/apple/snapshot-presentation',
  ]) {
    const source = path.join(root, directory);
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, 'Runner.swift'), '// packaged');
  }
  const installedFingerprint = computeRunnerSourceFingerprint(root);
  assert.equal(computeRunnerSourceFingerprint(root, 'packaged'), installedFingerprint);

  const checkout = path.join(root, 'apple/runner/AgentDeviceRunner');
  fs.mkdirSync(checkout, { recursive: true });
  fs.writeFileSync(path.join(checkout, 'Runner.swift'), '// checkout');
  assert.notEqual(computeRunnerSourceFingerprint(root), installedFingerprint);
  assert.equal(computeRunnerSourceFingerprint(root, 'packaged'), installedFingerprint);
});

function makeTempRoot(): string {
  const root = mkdtempForTestSync('agent-device-runner-source-');
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
