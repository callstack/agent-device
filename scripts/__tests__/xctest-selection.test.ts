// The check that keeps the runner XCTest lanes honest is itself only as good as its
// parsers, and all of its inputs are files nobody edits with this check in mind. So: the
// real tree must pass, a broken generated PR selector and a planted typo in a whole-bundle
// `-skip-testing:` flag must fail (the latter re-arms the 24-hour `testCommand` hang), and a
// planted guard that compiles a test out
// of every lane must fail as "dark". Synthetic sources cover the shapes the real tree
// happens not to contain today.

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, onTestFinished, test } from 'vitest';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import {
  buildReport,
  counts,
  ENTRY_POINT_METHOD,
  formatSummary,
  GUARDED_WORKFLOWS,
  HOST_XCTEST_SOURCE_FILE,
  iosPrTestIdentifiers,
  LANES,
  loadReport,
  NIGHTLY_WORKFLOW_FILE,
  parseFlaggedTests,
  PR_XCTEST_SOURCE_FILE,
  reportFailures,
  runnerPackageSourceFailures,
  type WorkflowSource,
} from '../check-xctest-selection.ts';
import { activeSource, PLATFORMS } from '../swift-conditional-compilation.ts';
import { readSwiftSources, RUNNER_TESTS_DIR } from '../xctest-declarations.ts';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');
const TARGET = 'AgentDeviceRunnerUITests';
const ENTRY_POINT = `${TARGET}/${ENTRY_POINT_METHOD}`;

function source(text: string) {
  return [{ file: 'RunnerTests+Fixture.swift', text }];
}

function realWorkflows(overrides: Readonly<Record<string, string>> = {}): WorkflowSource[] {
  return GUARDED_WORKFLOWS.map((workflow) => ({
    workflow,
    text: overrides[workflow] ?? fs.readFileSync(path.join(repoRoot, workflow), 'utf8'),
  }));
}

function realSources() {
  return readSwiftSources(path.join(repoRoot, RUNNER_TESTS_DIR));
}

/** Workflow texts that skip the entry point and consume the guard-derived PR selection. */
function laneWorkflows(): WorkflowSource[] {
  return [
    { workflow: HOST_XCTEST_SOURCE_FILE, text: `-skip-testing:${ENTRY_POINT}` },
    { workflow: NIGHTLY_WORKFLOW_FILE, text: `-skip-testing:${ENTRY_POINT}` },
    {
      workflow: PR_XCTEST_SOURCE_FILE,
      text:
        'node --experimental-strip-types scripts/check-xctest-selection.ts --ios-pr-tests\n' +
        'IOS_PR_TEST_ARGS+=("-only-testing:$test_id")\n' +
        'xcodebuild "${IOS_PR_TEST_ARGS[@]}"',
    },
  ];
}

const ENTRY_SOURCE = 'final class RunnerTests: XCTestCase {\n  func testCommand() {}\n}\n';

describe('the real tree', () => {
  test('every flagged identifier names a declared test its lane compiles, and nothing is dark', () => {
    expect(reportFailures(loadReport(repoRoot))).toEqual([]);
  });

  test('the three lanes partition the suite the way the classification says', () => {
    const report = loadReport(repoRoot);
    const { declared, host, pr, nightly, dark } = counts(report);
    // Not pinned to today's exact numbers; the invariants are the shape. The host lane
    // (macOS) and the nightly (iOS) both skip only the entry point, so together with the
    // simulator-only guard they cover everything else. The PR lane runs shared methods
    // with platform-dependent bodies. Only the server entry point stays outside every lane.
    expect(host).toBeGreaterThan(0);
    expect(nightly).toBeGreaterThan(pr);
    expect(pr).toBeGreaterThan(0);
    expect(dark).toBe(0);
    const reachedAnywhere = new Set(LANES.flatMap((entry) => [...report.reach[entry.id]]));
    expect(reachedAnywhere.size).toBe(declared - 1);
    expect(reachedAnywhere.has(ENTRY_POINT)).toBe(false);
    for (const id of report.reach.pr) expect(report.reach.nightly.has(id)).toBe(true);
    // The iPad leg is a named selection inside the nightly's whole-bundle reach: every test it
    // names must exist, compile for iOS, and stay small enough to be a selection, not a suite.
    expect(report.reach['nightly-ipad'].size).toBeGreaterThan(0);
    expect(report.reach['nightly-ipad'].size).toBeLessThanOrEqual(5);
    for (const id of report.reach['nightly-ipad']) expect(report.reach.nightly.has(id)).toBe(true);
    expect([...report.reach.pr].sort()).toEqual([...report.sharedPlatformBranchIds].sort());
    expect(iosPrTestIdentifiers(report.declaredTests, report.sharedPlatformBranchIds)).toEqual([
      ...report.reach.pr,
    ]);
    expect(
      report.reach.pr.has(
        `${TARGET}/RunnerTests/testSnapshotTraversalIdentityPreservesSameOriginNodesWithDifferentBounds`,
      ),
    ).toBe(true);
    expect(
      report.reach.pr.has(
        `${TARGET}/RunnerTests/testApplicationStateRawValuesMatchTheActivationDecoder`,
      ),
    ).toBe(true);
  });

  test('the whole-bundle lanes skip the runner server entry point, which is not a test', () => {
    // The whole reason -skip-testing: exists in this repo. `testCommand` opens an
    // NWListener and waits 24 hours; an unfiltered run would hang the lane to its timeout.
    const skipped = loadReport(repoRoot).flagged.filter((entry) => entry.flag === 'skip-testing');
    for (const entry of LANES.filter((entry) => entry.selection === 'whole')) {
      expect(
        skipped.filter((flag) => flag.workflow === entry.workflow).map((flag) => flag.identifier),
      ).toContain(ENTRY_POINT);
    }
    for (const entry of skipped) expect(entry.identifier).toBe(ENTRY_POINT);
  });

  test('the simulator-only tests are exactly the ones the macOS build compiles out', () => {
    // The classification convention (RunnerTests.swift): a test the host lane must not run
    // says so with an `os(iOS)` guard. Everything the iOS build compiles and the macOS build
    // does not is therefore simulator-only, and the nightly is the lane that runs it.
    const report = loadReport(repoRoot);
    const simulatorOnly = report.declaredTests.filter(
      (test) => test.platforms.includes('iOS') && !test.platforms.includes('macOS'),
    );
    expect(simulatorOnly.length).toBeGreaterThan(0);
    for (const test of simulatorOnly) {
      expect(report.reach.host.has(test.identifier)).toBe(false);
      expect(report.reach.nightly.has(test.identifier)).toBe(true);
      expect(report.reach.pr.has(test.identifier)).toBe(false);
    }
  });

  test('the declared set covers every addressable method in the target directory', () => {
    // Derived independently of the check: the directory is globbed here, with this test's
    // own loose declaration count, because the Xcode project uses a
    // PBXFileSystemSynchronizedRootGroup — every
    // .swift file in it is a member. Reusing the check's own file filter would make this
    // tautological, and a name-based filter is exactly the bug it caught
    // (RunnerTapPointPolicy.swift declared a test and does not start with "RunnerTests").
    const directory = path.join(repoRoot, RUNNER_TESTS_DIR);
    const countAddressableMethods = (sourceDirectory: string): number =>
      fs.readdirSync(sourceDirectory, { withFileTypes: true }).reduce((total, entry) => {
        const entryPath = path.join(sourceDirectory, entry.name);
        if (entry.isDirectory()) return total + countAddressableMethods(entryPath);
        if (!entry.isFile() || !entry.name.endsWith('.swift')) return total;
        const text = fs.readFileSync(entryPath, 'utf8');
        return (
          total + (text.match(/^[ \t]*(?:[\w@]+[ \t]+)*func[ \t]+test\w*[ \t]*\(/gm)?.length ?? 0)
        );
      }, 0);
    const counted = countAddressableMethods(directory);

    expect(counted).toBeGreaterThan(0);
    expect(loadReport(repoRoot).declared).toHaveLength(counted);
  });

  test('every #if condition in the tree is one the evaluator understands', () => {
    // The evaluator throws on vocabulary it does not know rather than guessing; the tree
    // must therefore stay inside that vocabulary, or the check goes red on the new guard.
    for (const entry of realSources()) {
      for (const platform of PLATFORMS) {
        for (const swift64 of [false, true]) {
          expect(() => activeSource(entry.text, platform, entry.file, swift64)).not.toThrow();
        }
      }
    }
  });

  test('the package-source boundary rejects an unguarded runner unit test', () => {
    const root = mkdtempForTestSync('agent-device-runner-package-selection-');
    onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
    const packageManifestPath = path.join(root, 'apple/snapshot-presentation/Package.runner.swift');
    fs.mkdirSync(path.dirname(packageManifestPath), { recursive: true });
    fs.writeFileSync(packageManifestPath, '// fixture package manifest\n');
    const sharedHeaderPath = path.join(
      root,
      'apple/snapshot-bridge/ForegroundApplicationGeometry.h',
    );
    fs.mkdirSync(path.dirname(sharedHeaderPath), { recursive: true });
    fs.writeFileSync(sharedHeaderPath, '#pragma once\n');
    const sourcePath = path.join(
      root,
      'apple/runner/AgentDeviceRunner/AgentDeviceRunnerUITests/RunnerTests+Fixture.swift',
    );
    fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
    fs.writeFileSync(sourcePath, 'extension RunnerTests {\n  func testLeaksIntoPackage() {}\n}\n');

    expect(runnerPackageSourceFailures(root).join('\n')).toContain('testLeaksIntoPackage');

    fs.writeFileSync(
      sourcePath,
      '#if AGENT_DEVICE_RUNNER_UNIT_TESTS\nextension RunnerTests {\n' +
        '  func testStaysInTests() {}\n}\n#endif\n',
    );
    expect(runnerPackageSourceFailures(root)).toEqual([]);
  });
});

describe('a planted typo', () => {
  test('a disconnected PR selector fails the workflow wiring check', () => {
    const workflow = laneWorkflows().find((entry) => entry.workflow === PR_XCTEST_SOURCE_FILE);
    if (!workflow?.text) throw new Error('Missing synthetic PR workflow');
    const report = buildReport(
      TARGET,
      source(
        `${ENTRY_SOURCE}#if os(iOS)\nextension RunnerTests {\n  func testIosOnly() {}\n}\n#endif\n`,
      ),
      laneWorkflows().map((entry) =>
        entry.workflow === PR_XCTEST_SOURCE_FILE
          ? { ...entry, text: workflow.text?.replace('--ios-pr-tests', '--wrong-mode') ?? null }
          : entry,
      ),
    );
    expect(reportFailures(report).join('\n')).toContain('does not invoke');
  });

  test('a handwritten PR identifier cannot silently narrow the generated selection', () => {
    const report = buildReport(
      TARGET,
      source(
        `${ENTRY_SOURCE}#if os(iOS)\nextension RunnerTests {\n  func testIosOnly() {}\n}\n#endif\n`,
      ),
      laneWorkflows().map((entry) =>
        entry.workflow === PR_XCTEST_SOURCE_FILE
          ? { ...entry, text: `${entry.text}\n-only-testing:${TARGET}/RunnerTests/testIosOnly` }
          : entry,
      ),
    );
    expect(reportFailures(report).join('\n')).toContain('hand-maintained XCTest selection');
  });

  test.each([
    ['nightly', NIGHTLY_WORKFLOW_FILE],
    ['host', HOST_XCTEST_SOURCE_FILE],
  ])(
    'a renamed `-skip-testing:` entry on the %s lane is reported as unknown AND as the hang it re-arms',
    (laneId, workflow) => {
      // Without this the typo is invisible: the lane would simply stop skipping, run
      // testCommand, and hang until timeout-minutes with no clue in the log.
      const text = fs.readFileSync(path.join(repoRoot, workflow), 'utf8');
      const typo = `${ENTRY_POINT}d`;
      const report = buildReport(
        TARGET,
        realSources(),
        realWorkflows({ [workflow]: text.replace(ENTRY_POINT, typo) }),
      );

      expect(report.unknown.map((entry) => [entry.flag, entry.identifier])).toEqual([
        ['skip-testing', typo],
      ]);
      const failures = reportFailures(report).join('\n');
      expect(failures).toContain('testCommand');
      expect(failures).toContain(`reachable by lane(s): ${laneId}`);
    },
  );

  test('an iOS-only addition enters nightly automatically without expanding the PR lane', () => {
    const iosMethod = '#if os(iOS)\nextension RunnerTests {\n  func testIosOnly() {}\n}\n#endif\n';
    const id = `${TARGET}/RunnerTests/testIosOnly`;
    const report = buildReport(TARGET, source(`${ENTRY_SOURCE}${iosMethod}`), laneWorkflows());
    expect(report.reach.nightly.has(id)).toBe(true);
    expect(report.reach.pr.has(id)).toBe(false);
    expect(buildReport(TARGET, source(ENTRY_SOURCE), laneWorkflows()).reach.pr.has(id)).toBe(false);
  });

  test.each([
    'os(iOS)',
    'canImport(UIKit)',
    'targetEnvironment(simulator)',
    'os(iOS) && compiler(>=6.4)',
    'os(iOS) && !compiler(>=6.4)',
  ])('a shared method with an in-body %s branch enters the generated PR selection', (condition) => {
    const report = buildReport(
      TARGET,
      source(
        `${ENTRY_SOURCE}extension RunnerTests {\n  func testSharedBranch() {\n#if ${condition}\n    XCTAssertTrue(true)\n#else\n    XCTAssertFalse(true)\n#endif\n  }\n}\n`,
      ),
      laneWorkflows(),
    );
    const id = `${TARGET}/RunnerTests/testSharedBranch`;
    expect(report.declaredTests.find((test) => test.identifier === id)?.platforms).toEqual([
      'iOS',
      'macOS',
      'tvOS',
    ]);
    expect(report.sharedPlatformBranchIds).toEqual([id]);
    expect(report.reach.pr.has(id)).toBe(true);
    expect(reportFailures(report)).toEqual([]);
  });

  test.each(['DEBUG', 'compiler(>=6.4)'])(
    'a platform-neutral in-body %s branch does not duplicate a host test',
    (condition) => {
      const report = buildReport(
        TARGET,
        source(
          `${ENTRY_SOURCE}extension RunnerTests {\n  func testSharedFlag() {\n#if ${condition}\n    XCTAssertTrue(true)\n#endif\n  }\n}\n`,
        ),
        laneWorkflows(),
      );
      expect(report.sharedPlatformBranchIds).toEqual([]);
      expect(report.reach.pr.has(`${TARGET}/RunnerTests/testSharedFlag`)).toBe(false);
    },
  );

  test('ambiguous shared method names fail closed instead of losing platform branches', () => {
    const report = buildReport(
      TARGET,
      source(
        `${ENTRY_SOURCE}extension RunnerTests {\n  func testSameName() {}\n}\nfinal class OtherTests: XCTestCase {\n  func testSameName() {}\n}\n`,
      ),
      laneWorkflows(),
    );
    expect(reportFailures(report).join('\n')).toContain(
      'ambiguous shared XCTest method testSameName',
    );
  });

  test('a skip flag naming a test that its lane cannot compile is reported', () => {
    const report = buildReport(
      TARGET,
      source(
        `${ENTRY_SOURCE}#if os(iOS)\nextension RunnerTests {\n  func testIosOnly() {}\n}\n#endif\n`,
      ),
      laneWorkflows().map((entry) =>
        entry.workflow === HOST_XCTEST_SOURCE_FILE
          ? { ...entry, text: `${entry.text}\n-skip-testing:${TARGET}/RunnerTests/testIosOnly` }
          : entry,
      ),
    );
    expect(report.unknown).toEqual([]);
    expect(report.uncompiled.map((entry) => entry.identifier)).toEqual([
      `${TARGET}/RunnerTests/testIosOnly`,
    ]);
    expect(reportFailures(report).join('\n')).toContain('never compiles');
  });
});

describe('a planted guard', () => {
  test('a test gated to a platform no lane runs is reported as dark', () => {
    // The real instance this rule was written for: two tests under `#if os(tvOS)` that no
    // lane had ever executed. Widening the guard to `|| os(macOS)` put them on the host lane.
    const report = buildReport(
      TARGET,
      source(
        `${ENTRY_SOURCE}#if AGENT_DEVICE_RUNNER_UNIT_TESTS\nextension RunnerTests {\n` +
          '  func testEverywhere() {}\n#if os(tvOS)\n  func testTvOnly() {}\n#endif\n}\n#endif\n',
      ),
      laneWorkflows(),
    );
    expect(report.dark).toEqual([`${TARGET}/RunnerTests/testTvOnly`]);
    expect(report.reach.host.has(`${TARGET}/RunnerTests/testEverywhere`)).toBe(true);
    expect(report.reach.nightly.has(`${TARGET}/RunnerTests/testEverywhere`)).toBe(true);
    expect(reportFailures(report).join('\n')).toContain('reachable by no lane');
  });

  test('a simulator-only guard keeps a test off the host lane and on the nightly', () => {
    const report = buildReport(
      TARGET,
      source(
        `${ENTRY_SOURCE}extension RunnerTests {\n#if AGENT_DEVICE_RUNNER_UNIT_TESTS && os(iOS)\n` +
          '  func testLaunchesApp() {}\n#endif\n}\n',
      ),
      laneWorkflows(),
    );
    const id = `${TARGET}/RunnerTests/testLaunchesApp`;
    expect(report.reach.host.has(id)).toBe(false);
    expect(report.reach.nightly.has(id)).toBe(true);
    expect(report.reach.pr.has(id)).toBe(false);
    expect(reportFailures(report)).toEqual([]);
  });

  test('a whole-bundle lane that stops skipping the entry point is reported as reaching it', () => {
    const report = buildReport(TARGET, source(ENTRY_SOURCE), [
      { workflow: HOST_XCTEST_SOURCE_FILE, text: 'run: xcodebuild test-without-building' },
      { workflow: NIGHTLY_WORKFLOW_FILE, text: `-skip-testing:${ENTRY_POINT}` },
      laneWorkflows().find((entry) => entry.workflow === PR_XCTEST_SOURCE_FILE)!,
    ]);
    expect(report.entryPointReachedBy).toEqual(['host']);
    expect(reportFailures(report).join('\n')).toContain('reachable by lane(s): host');
  });

  test('the generated PR selection excludes the entry point even under an iOS-only guard', () => {
    const report = buildReport(
      TARGET,
      source(`#if os(iOS)\n${ENTRY_SOURCE}#endif\n`),
      laneWorkflows(),
    );
    expect(report.reach.pr.has(ENTRY_POINT)).toBe(false);
  });
});

describe('the workflow scan', () => {
  test('reads both flags on the multi-line xcodebuild invocation', () => {
    expect(
      parseFlaggedTests(
        PR_XCTEST_SOURCE_FILE,
        [
          '          xcodebuild test-without-building \\',
          '            -xctestrun "$XCTESTRUN_PATH" \\',
          `            -only-testing:${TARGET}/RunnerTests/testOne \\`,
          `            -skip-testing:${TARGET}/RunnerTests/testTwo`,
        ].join('\n'),
      ),
    ).toEqual([
      {
        workflow: PR_XCTEST_SOURCE_FILE,
        flag: 'only-testing',
        identifier: `${TARGET}/RunnerTests/testOne`,
        line: 3,
      },
      {
        workflow: PR_XCTEST_SOURCE_FILE,
        flag: 'skip-testing',
        identifier: `${TARGET}/RunnerTests/testTwo`,
        line: 4,
      },
    ]);
  });

  test('ignores comments, which is where these workflows discuss their own flags', () => {
    // A real defect in this check's first draft: both workflows explain `-only-testing:`
    // and `-skip-testing:` in comments, and the scan counted the prose as configuration —
    // inflating the reported PR selection and inventing a skip the nightly never makes.
    expect(
      parseFlaggedTests(
        NIGHTLY_WORKFLOW_FILE,
        [
          `      # A typo re-arms the hang: -skip-testing:${TARGET}/RunnerTests/testProse`,
          `            -skip-testing:${TARGET}/RunnerTests/testReal`,
        ].join('\n'),
      ),
    ).toEqual([
      {
        workflow: NIGHTLY_WORKFLOW_FILE,
        flag: 'skip-testing',
        identifier: `${TARGET}/RunnerTests/testReal`,
        line: 2,
      },
    ]);
  });

  test('reads every flag on one line, not just the first', () => {
    // Nothing stops two flags sharing a line, and matching only the first is silently
    // permissive in the skip direction — the unseen entry would be a lane that stopped
    // skipping the 24-hour entry point with no signal.
    expect(
      parseFlaggedTests(
        NIGHTLY_WORKFLOW_FILE,
        `-skip-testing:${TARGET}/RunnerTests/testOne -skip-testing:${TARGET}/RunnerTests/testTwo`,
      ).map((entry) => entry.identifier),
    ).toEqual([`${TARGET}/RunnerTests/testOne`, `${TARGET}/RunnerTests/testTwo`]);
  });

  test('a bare flag mention with no identifier after it is not a selection', () => {
    expect(
      parseFlaggedTests(PR_XCTEST_SOURCE_FILE, 'run: echo "-only-testing: is a flag"'),
    ).toEqual([]);
  });

  test('leaves another target alone rather than guessing about sources it cannot see', () => {
    const report = buildReport(
      TARGET,
      source(`${ENTRY_SOURCE}extension RunnerTests {\n  func testOne() {}\n}\n`),
      [
        {
          workflow: PR_XCTEST_SOURCE_FILE,
          text: `-only-testing:SomeOtherTarget/OtherTests/testUnknown\n-only-testing:${TARGET}/RunnerTests/testOne`,
        },
        { workflow: HOST_XCTEST_SOURCE_FILE, text: `-skip-testing:${ENTRY_POINT}` },
        { workflow: NIGHTLY_WORKFLOW_FILE, text: `-skip-testing:${ENTRY_POINT}` },
      ],
    );
    expect(report.unknown).toEqual([]);
    expect(report.uncompiled).toEqual([]);
    expect(report.flagged).toHaveLength(4);
  });
});

describe('the blind-parse guards', () => {
  const oneTest = () => source(`${ENTRY_SOURCE}extension RunnerTests {\n  func testOne() {}\n}\n`);

  test('a guarded workflow that no longer exists fails instead of leaving a stale claim', () => {
    const report = buildReport(TARGET, oneTest(), [
      ...laneWorkflows().filter((entry) => entry.workflow !== NIGHTLY_WORKFLOW_FILE),
      { workflow: NIGHTLY_WORKFLOW_FILE, text: null },
    ]);
    expect(reportFailures(report).join('\n')).toContain(NIGHTLY_WORKFLOW_FILE);
  });

  test('an empty declaration scan fails instead of reporting a healthy list', () => {
    const report = buildReport(TARGET, source('// nothing here\n'), laneWorkflows());
    expect(reportFailures(report).join('\n')).toContain('declaration scan is broken');
  });

  test('an empty workflow scan fails instead of reporting a healthy list', () => {
    const report = buildReport(TARGET, oneTest(), [{ workflow: PR_XCTEST_SOURCE_FILE, text: '' }]);
    expect(reportFailures(report).join('\n')).toContain('stopped filtering');
  });
});

describe('the summary line', () => {
  test('reports the per-lane reach a reader needs to see the partition', () => {
    const report = loadReport(repoRoot);
    const { declared, host, pr, nightly, nightlyIpad, dark } = counts(report);
    const summary = formatSummary(report);
    expect(summary).toContain(`${declared} declared`);
    expect(summary).toContain(`reaches ${host}, PR iOS branch lane`);
    expect(summary).toContain(`selects ${pr}, nightly`);
    expect(summary).toContain(`reaches ${nightly}, its iPad leg selects ${nightlyIpad};`);
    expect(summary).toContain(`${dark} reachable by no lane`);
  });
});
