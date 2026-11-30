import assert from 'node:assert/strict';
import { test } from 'vitest';
import { portableXctestrunEdits } from '../ios-local-runner-xctestrun.mjs';

const mainThreadChecker =
  '/var/run/com.apple.security.cryptexd/mnt/com.apple.iPhoneOS.SimulatorRuntime-v24.1.434.0.3hK1Gb/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 27.0.simruntime/Contents/Resources/RuntimeRoot/usr/lib/libMainThreadChecker.dylib';

// The shape Xcode 27.1 writes for the runner's build-for-testing with its default test plan.
function xcode27Xctestrun(testingEnvironment: Record<string, string>) {
  return {
    CodeCoverageBuildableInfos: [
      {
        Name: 'AgentDeviceRunner.app',
        ProductPaths: [
          '__TESTROOT__/Debug-iphonesimulator/AgentDeviceRunner.app/AgentDeviceRunner',
        ],
        SourceFiles: ['AgentDeviceRunnerApp.m'],
        SourceFilesCommonPathPrefix:
          '/Users/runner/_work/agent-device/agent-device/apple/runner/AgentDeviceRunner/AgentDeviceRunner/',
      },
    ],
    TestConfigurations: [
      {
        TestTargets: [
          {
            EnvironmentVariables: { DYLD_INSERT_LIBRARIES: '/usr/lib/libRPAC.dylib' },
            TestHostPath: '__TESTROOT__/Debug-iphonesimulator/AgentDeviceRunnerUITests-Runner.app',
            TestBundlePath: '__TESTHOST__/PlugIns/AgentDeviceRunnerUITests.xctest',
            TestingEnvironmentVariables: {
              DYLD_FRAMEWORK_PATH: '/private__TESTROOT__/Debug-iphonesimulator',
              ...testingEnvironment,
            },
          },
        ],
      },
    ],
  };
}

test('drops the build host source prefix and Main Thread Checker path from a release xctestrun', () => {
  assert.deepEqual(
    portableXctestrunEdits(xcode27Xctestrun({ DYLD_INSERT_LIBRARIES: mainThreadChecker })),
    [
      { keyPath: 'CodeCoverageBuildableInfos' },
      {
        keyPath:
          'TestConfigurations.0.TestTargets.0.TestingEnvironmentVariables.DYLD_INSERT_LIBRARIES',
      },
    ],
  );
});

test('keeps the other inserted libraries when it drops the Main Thread Checker', () => {
  const edits = portableXctestrunEdits(
    xcode27Xctestrun({
      DYLD_INSERT_LIBRARIES: `__TESTROOT__/Debug-iphonesimulator/libProbe.dylib:${mainThreadChecker}`,
    }),
  );
  assert.deepEqual(edits.at(-1), {
    keyPath: 'TestConfigurations.0.TestTargets.0.TestingEnvironmentVariables.DYLD_INSERT_LIBRARIES',
    value: '__TESTROOT__/Debug-iphonesimulator/libProbe.dylib',
  });
});

test('still refuses any other host-absolute path', () => {
  assert.throws(
    () => portableXctestrunEdits(xcode27Xctestrun({ DYLD_LIBRARY_PATH: '/Users/runner/lib' })),
    /Absolute path in xctestrun: DYLD_LIBRARY_PATH/,
  );
  assert.throws(
    () =>
      portableXctestrunEdits(
        xcode27Xctestrun({ DYLD_INSERT_LIBRARIES: '/Users/runner/libMainThreadChecker.dylib' }),
      ),
    /Absolute path in xctestrun: DYLD_INSERT_LIBRARIES/,
  );
});
