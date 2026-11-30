import assert from 'node:assert/strict';
import { test } from 'vitest';
import { portableXctestrun } from '../ios-local-runner-xctestrun.mjs';

const mainThreadChecker =
  '/var/run/com.apple.security.cryptexd/mnt/com.apple.iPhoneOS.SimulatorRuntime-v24.1.434.0.3hK1Gb/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 27.0.simruntime/Contents/Resources/RuntimeRoot/usr/lib/libMainThreadChecker.dylib';

const coverageProduct =
  '__TESTROOT__/Debug-iphonesimulator/AgentDeviceRunner.app/AgentDeviceRunner';

// The shape Xcode 27.1 writes for the runner's build-for-testing with its default test plan.
function xcode27Xctestrun({
  sourceFiles = ['AgentDeviceRunnerApp.m'],
  testingEnvironment = {},
}: {
  sourceFiles?: string[];
  testingEnvironment?: Record<string, string>;
}) {
  return {
    CodeCoverageBuildableInfos: [
      {
        Name: 'AgentDeviceRunner.app',
        ProductPaths: [coverageProduct],
        SourceFiles: sourceFiles,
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

test('ships Xcode 27 xctestrun without the build host source prefix or Main Thread Checker', () => {
  const portable = portableXctestrun(
    xcode27Xctestrun({ testingEnvironment: { DYLD_INSERT_LIBRARIES: mainThreadChecker } }),
  );
  assert.deepEqual(portable.CodeCoverageBuildableInfos, [
    {
      Name: 'AgentDeviceRunner.app',
      ProductPaths: [coverageProduct],
      SourceFiles: ['AgentDeviceRunnerApp.m'],
    },
  ]);
  assert.deepEqual(portable.TestConfigurations, [
    {
      TestTargets: [
        {
          EnvironmentVariables: { DYLD_INSERT_LIBRARIES: '/usr/lib/libRPAC.dylib' },
          TestHostPath: '__TESTROOT__/Debug-iphonesimulator/AgentDeviceRunnerUITests-Runner.app',
          TestBundlePath: '__TESTHOST__/PlugIns/AgentDeviceRunnerUITests.xctest',
          TestingEnvironmentVariables: {
            DYLD_FRAMEWORK_PATH: '__TESTROOT__/Debug-iphonesimulator',
          },
        },
      ],
    },
  ]);
});

test('keeps other inserted libraries without their /private TESTROOT prefix', () => {
  const portable = portableXctestrun(
    xcode27Xctestrun({
      testingEnvironment: {
        DYLD_INSERT_LIBRARIES: `/private__TESTROOT__/Debug-iphonesimulator/libProbe.dylib:${mainThreadChecker}`,
      },
    }),
  );
  assert.deepEqual(portable.TestConfigurations, [
    {
      TestTargets: [
        {
          EnvironmentVariables: { DYLD_INSERT_LIBRARIES: '/usr/lib/libRPAC.dylib' },
          TestHostPath: '__TESTROOT__/Debug-iphonesimulator/AgentDeviceRunnerUITests-Runner.app',
          TestBundlePath: '__TESTHOST__/PlugIns/AgentDeviceRunnerUITests.xctest',
          TestingEnvironmentVariables: {
            DYLD_FRAMEWORK_PATH: '__TESTROOT__/Debug-iphonesimulator',
            DYLD_INSERT_LIBRARIES: '__TESTROOT__/Debug-iphonesimulator/libProbe.dylib',
          },
        },
      ],
    },
  ]);
});

test('refuses a host-absolute coverage source file', () => {
  assert.throws(
    () => portableXctestrun(xcode27Xctestrun({ sourceFiles: ['/Users/runner/Secret.m'] })),
    /Absolute path in xctestrun: SourceFiles/,
  );
});

test('refuses a Main Thread Checker outside a simulator runtime', () => {
  assert.throws(
    () =>
      portableXctestrun(
        xcode27Xctestrun({
          testingEnvironment: {
            DYLD_INSERT_LIBRARIES: '/tmp/probe/usr/lib/libMainThreadChecker.dylib',
          },
        }),
      ),
    /Absolute path in xctestrun: DYLD_INSERT_LIBRARIES/,
  );
});

test('refuses any other host-absolute path', () => {
  assert.throws(
    () =>
      portableXctestrun(
        xcode27Xctestrun({ testingEnvironment: { DYLD_LIBRARY_PATH: '/Users/runner/lib' } }),
      ),
    /Absolute path in xctestrun: DYLD_LIBRARY_PATH/,
  );
});
