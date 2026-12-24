import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { parseReplayScriptDetailed } from '@agent-device/ad-script';
import { PUBLIC_COMMANDS } from '@agent-device/command-registry/catalog';
import {
  assertCoverageClassificationSummaryWiredToManifest,
  assertCoverageGapRowsAreOwned,
} from './support/coverage-classification.ts';
import {
  LINUX_COMMAND_EVIDENCE,
  LINUX_PLATFORM_COVERAGE,
  LINUX_PLATFORM_COVERAGE_CLASSIFICATION_SUMMARY,
  LINUX_REPLAY_EVIDENCE,
  liveCommandsForLinuxCommandEvidence,
  liveCommandsForLinuxReplay,
} from './linux-e2e/coverage.ts';
import {
  LINUX_COMMAND_EVIDENCE_COMMANDS,
  LINUX_COMMAND_EVIDENCE_SCRIPT,
} from './linux-e2e/command-evidence.ts';

const publicCommands = Object.values(PUBLIC_COMMANDS).sort();

test('Linux coverage declarations cover exactly the public catalog with an assertion and owner', () => {
  assert.deepEqual(Object.keys(LINUX_PLATFORM_COVERAGE).sort(), publicCommands);
  assertCoverageGapRowsAreOwned('Linux', LINUX_PLATFORM_COVERAGE);

  for (const command of publicCommands) {
    const entry = LINUX_PLATFORM_COVERAGE[command];
    assert.ok(entry.assertion.trim().length > 0, `${command} needs an observable assertion`);
    if (entry.level === 'live' || entry.level === 'command-contract') {
      assert.ok(entry.owner.path.trim().length > 0, `${command} needs an evidence path`);
      assert.ok(entry.owner.test.trim().length > 0, `${command} needs named evidence`);
    }
  }
});

test('Linux coverage classification summary is the rollup of the manifest declarations', () => {
  // Focus (#1925), click, and type are live through the replay; the separate command-evidence
  // lane adds generic-command rows without changing it. Artifact inventory stays a gap because
  // local Linux screenshot paths are not daemon-downloadable.
  assertCoverageClassificationSummaryWiredToManifest(
    'Linux',
    LINUX_PLATFORM_COVERAGE,
    LINUX_PLATFORM_COVERAGE_CLASSIFICATION_SUMMARY,
    publicCommands,
  );
});

test('Linux live declarations equal the commands parsed from the smoke replay script', () => {
  const replaySource = fs.readFileSync(path.resolve(LINUX_REPLAY_EVIDENCE.path), 'utf8');
  assert.ok(replaySource.includes(LINUX_REPLAY_EVIDENCE.test));

  const replayCommands = new Set(
    parseReplayScriptDetailed(replaySource).actions.map((action) => action.command),
  );
  const liveCommands = liveCommandsForLinuxReplay();
  assert.deepEqual(liveCommands.length, 8);
  assert.deepEqual(
    [...replayCommands].sort(),
    [...liveCommands].sort(),
    'the parsed smoke replay command set must remain unchanged',
  );
  for (const command of liveCommands) {
    assert.equal(
      replayCommands.has(command),
      true,
      `${command} is not a parsed action of ${LINUX_REPLAY_EVIDENCE.path}`,
    );
  }
});

test('Linux command-evidence declarations match command assertions named in the lane runner source', () => {
  const runnerPath = path.resolve(LINUX_COMMAND_EVIDENCE.path);
  const runnerSource = fs.readFileSync(runnerPath, 'utf8');
  assert.ok(runnerSource.includes(LINUX_COMMAND_EVIDENCE.test));
  assert.match(
    runnerSource,
    /runSourceCliJsonSync\(args, \{ env, timeoutMs: options\?\.timeoutMs \}\)/,
    'Linux source CLI adapter must forward the shared harness timeout bound',
  );

  const scriptPath = path.resolve(LINUX_COMMAND_EVIDENCE_SCRIPT);
  const scriptSource = fs.readFileSync(scriptPath, 'utf8');
  assert.ok(scriptSource.includes('find role "button" exists'));
  assert.deepEqual(
    new Set(liveCommandsForLinuxCommandEvidence()),
    new Set(LINUX_COMMAND_EVIDENCE_COMMANDS),
  );

  for (const command of LINUX_COMMAND_EVIDENCE_COMMANDS) {
    assert.match(
      runnerSource,
      new RegExp(`verifyCommand\\([\\s\\S]{0,220}C\\.${command}\\b`),
      `${command} must have a named command-evidence assertion in the runner source`,
    );
  }
});

test('Linux contract declarations name an existing file containing the evidence test text', () => {
  for (const [command, entry] of Object.entries(LINUX_PLATFORM_COVERAGE)) {
    if (entry.level !== 'command-contract') continue;
    const evidencePath = path.resolve(entry.owner.path);
    assert.equal(fs.existsSync(evidencePath), true, `${command} owner does not exist`);
    assert.equal(
      fs.readFileSync(evidencePath, 'utf8').includes(entry.owner.test),
      true,
      `${command} owner file lacks the evidence test text`,
    );
  }
});

test('Linux accepted-gap rows are exactly the pinned command list', () => {
  const acceptedCommands = Object.entries(LINUX_PLATFORM_COVERAGE)
    .filter(([, entry]) => entry.level === 'accepted-gap')
    .map(([command]) => command)
    .sort();
  assert.deepEqual(acceptedCommands, [
    'artifacts',
    'audit',
    'install',
    'install-from-source',
    'logs',
    'pull',
    'push',
    'record',
    'reinstall',
    'shutdown',
    'trace',
    'uninstall',
  ]);
});
