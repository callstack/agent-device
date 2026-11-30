import assert from 'node:assert/strict';
import { test } from 'vitest';
import { portableXctestrunXml } from '../ios-local-runner-xctestrun.mjs';

const mainThreadChecker =
  '/var/run/com.apple.security.cryptexd/mnt/com.apple.iPhoneOS.SimulatorRuntime-v24.1.434.0.3hK1Gb/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 27.0.simruntime/Contents/Resources/RuntimeRoot/usr/lib/libMainThreadChecker.dylib';

const header = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
`;

// The layout `plutil -convert xml1` writes for the runner's Xcode 27.1 build-for-testing.
function xcode27Xml({
  sourceFile = 'AgentDeviceRunnerApp.m',
  testingEnvironment = '',
}: {
  sourceFile?: string;
  testingEnvironment?: string;
}) {
  return `${header}	<key>CodeCoverageBuildableInfos</key>
	<array>
		<dict>
			<key>Name</key>
			<string>AgentDeviceRunner.app</string>
			<key>SourceFiles</key>
			<array>
				<string>${sourceFile}</string>
			</array>
			<key>SourceFilesCommonPathPrefix</key>
			<string>/Users/runner/_work/agent-device/agent-device/apple/runner/AgentDeviceRunner/AgentDeviceRunner/</string>
		</dict>
	</array>
	<key>TestConfigurations</key>
	<array>
		<dict>
			<key>TestTargets</key>
			<array>
				<dict>
					<key>DefaultTestExecutionTimeAllowance</key>
					<integer>9007199254740993</integer>
					<key>EnvironmentVariables</key>
					<dict>
						<key>DYLD_INSERT_LIBRARIES</key>
						<string>/usr/lib/libRPAC.dylib</string>
					</dict>
					<key>IsUITestBundle</key>
					<true/>
					<key>TestHostPath</key>
					<string>__TESTROOT__/Debug-iphonesimulator/AgentDeviceRunnerUITests-Runner.app</string>
					<key>TestTimeout</key>
					<real>30</real>
					<key>TestingEnvironmentVariables</key>
					<dict>
						<key>DYLD_FRAMEWORK_PATH</key>
						<string>/private__TESTROOT__/Debug-iphonesimulator</string>
${testingEnvironment}					</dict>
				</dict>
			</array>
		</dict>
	</array>
</dict>
</plist>
`;
}

function insertedLibraries(value: string) {
  return `						<key>DYLD_INSERT_LIBRARIES</key>
						<string>${value}</string>
`;
}

test('ships Xcode 27 xctestrun without the source prefix or Main Thread Checker, other values intact', () => {
  const expected = xcode27Xml({})
    .replace(/\t\t\t<key>SourceFilesCommonPathPrefix<\/key>\n.*\n/, '')
    .replace('/private__TESTROOT__/', '__TESTROOT__/');
  assert.equal(
    portableXctestrunXml(xcode27Xml({ testingEnvironment: insertedLibraries(mainThreadChecker) })),
    expected,
  );
  assert.match(expected, /<integer>9007199254740993<\/integer>/);
  assert.match(expected, /<real>30<\/real>/);
});

test('keeps other inserted libraries without their /private TESTROOT prefix', () => {
  const portable = portableXctestrunXml(
    xcode27Xml({
      testingEnvironment: insertedLibraries(
        `/private__TESTROOT__/Debug-iphonesimulator/libProbe.dylib:${mainThreadChecker}`,
      ),
    }),
  );
  assert.ok(
    portable.includes(
      `${insertedLibraries('__TESTROOT__/Debug-iphonesimulator/libProbe.dylib')}\t\t\t\t\t</dict>`,
    ),
  );
});

test('refuses a host-absolute coverage source file', () => {
  assert.throws(
    () => portableXctestrunXml(xcode27Xml({ sourceFile: '/Users/runner/Secret.m' })),
    /Absolute path in xctestrun: SourceFiles/,
  );
});

test('refuses a Main Thread Checker outside a simulator runtime', () => {
  assert.throws(
    () =>
      portableXctestrunXml(
        xcode27Xml({
          testingEnvironment: insertedLibraries('/tmp/probe/usr/lib/libMainThreadChecker.dylib'),
        }),
      ),
    /Absolute path in xctestrun: DYLD_INSERT_LIBRARIES/,
  );
});

test('refuses a numeric character reference that could hide an absolute path', () => {
  assert.throws(
    () =>
      portableXctestrunXml(
        xcode27Xml({
          testingEnvironment: `						<key>DYLD_LIBRARY_PATH</key>
						<string>&#47;Users/runner/lib</string>
`,
        }),
      ),
    /Unsupported xctestrun XML entity: &/,
  );
});
