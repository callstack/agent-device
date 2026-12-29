import { AppError } from '@agent-device/kernel/errors';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type {
  RunnerDeviceReadinessFailureReason,
  RunnerStartupFailureReason,
} from '../runner-error-classification.ts';
import { RUNNER_DEVICE_READINESS_FAILURE_REASONS } from '../runner-error-classification.ts';
import type { IosPhysicalDeviceRunnerControl } from '../runner-physical-device.ts';
import { IOS_SIMULATOR } from './device-fixtures.ts';

/**
 * Recorded startup failures for {@link classifyRunnerStartupFailure} (#2680).
 *
 * Provenance is the point of this file, so it is stated per entry and never as a blanket claim:
 *
 * - `captured` — `output` was pasted from a run, and `command` plus `xcodeVersion` (from
 *   `xcodebuild -version`) were recorded with it in the same run.
 * - `reported-log-excerpt` — `output` was pasted from a `runner.log` someone else ran, and the
 *   versions in `xcodeVersion` are the ones that reporter stated. No `command`: the host that
 *   produced it is not reachable from here, which is also why no run on this machine can promote
 *   such an entry to `captured`.
 * - `shipped-sniff-trigger` — the substrings a rule matches are the ones shipped in
 *   `resolveSigningFailureHint` before #2680, which is evidence xcodebuild can emit them. The
 *   sentence around them is ours, so `command` and `xcodeVersion` stay unrecorded.
 * - `invented-shape` — no shipped trigger and no capture. The entry exists to exercise a rule and
 *   makes no claim about wording xcodebuild prints.
 *
 * The two kinds with no observation behind the invocation — `shipped-sniff-trigger` and
 * `invented-shape` — are `unobserved` for `xcodeVersion` and carry no `command`: an invocation we did
 * not run is not provenance. `captured` records both, and `reported-log-excerpt` records the version
 * its reporter stated and no command. The capture commands for the uncaptured rows are in
 * `git show 59fdf008b9:.device-evidence/CHECKLIST-runner-failures.md`. Nothing in the classifier reads
 * these fields; they exist so a reason can be traced to an observation instead of to a guess.
 *
 * Blocked on the host, not unexamined. One run on a physical iPhone with Xcode 26.2 settled the
 * shape question these rows were held on — `No profiles for '<id>' were found` arrives as one long
 * `error:` line, not a wrapped one — and `no-profiles-for-bundle-id` below is now `captured`. The
 * rest are gated on an Apple account this machine does not have, and they need it for the same
 * reason: the build either signs successfully or dies before reaching the diagnostic a row keys on.
 * `requires-development-team` and `requires-development-team-message-only` need an account that is
 * signed in with no development team; automatic signing resolves the team from any installed
 * identity, so unsetting `AGENT_DEVICE_IOS_TEAM_ID` builds successfully.
 * `bundle-id-registration-failed`, `app-id-not-available` and the `bundle_identifier_unavailable`
 * rule it feeds, plus `profile-does-not-cover-app-id` (`Provisioning profile` + `doesn't include`)
 * and `profile-expired` (`Provisioning profile` + `has expired`), all need a profile and an app id
 * already claimed by someone else: against a working account `-allowProvisioningUpdates` registers
 * or repairs the id, so the conflict text is never printed and the build reaches signing success.
 * Each of those rows is therefore uninducible here rather than untested, and none of them should be
 * read as waiting on effort this machine can supply.
 */

export type RunnerStartupFailureSite =
  | 'build-for-testing'
  | 'launch-test-without-building'
  | 'host-dev-tools-security'
  | 'device-readiness';

/**
 * The two states a device reports about itself (#2683), in the shape `readIosDeviceReadiness`
 * publishes them. They are recorded as states rather than as payload text because the states are the
 * evidence: the payload they came from is captured in
 * `packages/platform-apple/src/core/__tests__/fixtures/ios-device-info-details.json`.
 */
/**
 * The two states a device payload carries. `remedies` is left out on purpose: that wording is ours and
 * arrives on the report, so a fixture that recorded it would be recording our own advice as if the
 * phone had said it.
 */
export type IosDeviceReadinessReport = Omit<
  Extract<
    Awaited<ReturnType<IosPhysicalDeviceRunnerControl['readDeviceReadiness']>>,
    {
      available: true;
    }
  >,
  'available' | 'remedies'
>;

/**
 * Whether the text reaches the build catch inside the exec error's `details` (`exec-details`, which
 * is how a non-zero `xcodebuild` arrives) or only in the thrown message (`message-only`, which is
 * how anything the exec layer raised as a plain `Error` arrives after the catch wraps `String(err)`).
 */
export type RunnerStartupFailureCarrier = 'exec-details' | 'message-only' | 'host-timeout';

const UNOBSERVED = 'unobserved';

/** `xcodebuild -version` for the destination captures below (#2963 review). */
const CAPTURED_DESTINATION_XCODE_VERSION = 'Xcode 26.2 / Build version 17C52';

/**
 * Recoverable reported-log-excerpt from #3963, sanitized on macOS 27.0.1 / Xcode 27.1. The same
 * test-without-building launch reached AGENT_DEVICE_RUNNER_LISTENER_READY about 2.935s later.
 */
export const CAPTURED_RECOVERABLE_SERVICE_HUB_OUTPUT =
  'DTServiceHubClient failed to bless service hub for simulator <simulator> (<udid>) ' +
  'NSUnderlyingError={Error Domain=DTServiceHubClient Code=2 "Connection to Simulator service hub (...) interrupted. Simulator service hub IS still alive."}\n';

/** The scoped-set simulator the destination captures targeted, and a set that does not hold it. */
export const CAPTURED_SCOPED_SIMULATOR = {
  udid: '9DD70D58-C485-4CE5-8743-5FED48468446',
  setWithoutUdid: '/Users/<user>/simulator-sets/empty',
} as const;

/**
 * The runner launch (`test-without-building`) output for {@link CAPTURED_SCOPED_SIMULATOR} with
 * `-DVTSimulatorSetLocation` naming the set that does not hold it, captured with the launch argv from
 * `runner-process-launch.ts` against a cached xctestrun. Host destination lines are left out, and
 * home, checkout and temp paths are placeholders.
 */
export const CAPTURED_LAUNCH_DESTINATION_NOT_FOUND_OUTPUT =
  'Command line invocation:\n    /Applications/Xcode-26.2.0.app/Contents/Developer/usr/bin/xcodebuild test-without-building -only-testing AgentDeviceRunnerUITests/RunnerTests/testCommand -parallel-testing-enabled NO -test-timeouts-enabled NO -collect-test-diagnostics never -maximum-concurrent-test-simulator-destinations 1 -destination-timeout 20 -xctestrun /Users/<user>/.agent-device/apple-runner/derived/ios-simulator/cache-327953f5ae7efca8/Build/Products/AgentDeviceRunner_AgentDeviceRunnerUITests_iphonesimulator26.2-arm64.xctestrun -derivedDataPath /Users/<user>/runner-derived -destination "platform=iOS Simulator,id=9DD70D58-C485-4CE5-8743-5FED48468446" -DVTSimulatorSetLocation=/Users/<user>/simulator-sets/empty\n\n2026-09-25 14:06:21.656 xcodebuild[56376:166317816] [MT] IDERunDestination: Supported platforms for the buildables in the current scheme is empty.\n2026-09-25 14:06:21.753 xcodebuild[56376:166317816] [MT] IDERunDestination: Supported platforms for the buildables in the current scheme is empty.\n2026-09-25 14:06:41.674 xcodebuild[56376:166317816] [MT] IDERunDestination: Supported platforms for the buildables in the current scheme is empty.\n2026-09-25 14:06:41.685 xcodebuild[56376:166317816] Writing error result bundle to /var/folders/<tmp>/T/ResultBundle_2026-25-09_14-06-0041.xcresult\nxcodebuild: error: Unable to find a device matching the provided destination specifier:\n\t\t{ platform:iOS Simulator, id:9DD70D58-C485-4CE5-8743-5FED48468446 }\n\n\tThe requested device could not be found because no available devices matched the request.\n\n\tAvailable destinations for the "AgentDeviceRunner" scheme:\n\t\t{ platform:iOS, id:dvtdevice-DVTiPhonePlaceholder-iphoneos:placeholder, name:Any iOS Device }\n\t\t{ platform:iOS Simulator, id:dvtdevice-DVTiOSDeviceSimulatorPlaceholder-iphonesimulator:placeholder, name:Any iOS Simulator Device }\n\t\t{ platform:macOS, name:Any Mac }\n\t\t{ platform:macOS, variant:Mac Catalyst, name:Any Mac }\n\t\t{ platform:tvOS, id:dvtdevice-DVTiOSDevicePlaceholder-appletvos:placeholder, name:Any tvOS Device }\n\t\t{ platform:tvOS Simulator, id:dvtdevice-DVTiOSDeviceSimulatorPlaceholder-appletvsimulator:placeholder, name:Any tvOS Simulator Device }\n\t\t{ platform:visionOS, id:dvtdevice-DVTiOSDevicePlaceholder-xros:placeholder, name:Any visionOS Device }\n\t\t{ platform:visionOS Simulator, id:dvtdevice-DVTiOSDeviceSimulatorPlaceholder-xrsimulator:placeholder, name:Any visionOS Simulator Device }\n\t\t{ platform:watchOS, id:dvtdevice-DVTiOSDevicePlaceholder-watchos:placeholder, name:Any watchOS Device }\n\t\t{ platform:watchOS Simulator, id:dvtdevice-DVTiOSDeviceSimulatorPlaceholder-watchsimulator:placeholder, name:Any watchOS Simulator Device }\n';

export type RunnerStartupFailureFixture = Readonly<{
  /** Stable name for a focused test or a review comment. */
  id: string;
  /** The reason this output must reach the caller with. */
  reason: RunnerStartupFailureReason;
  /** Which throw site receives this output. */
  site: RunnerStartupFailureSite;
  carrier?: RunnerStartupFailureCarrier;
  /** The deadline the host killed this command at, for the `host-timeout` carrier. */
  hostTimeoutMs?: number;
  /** The invocation that produced {@link RunnerStartupFailureFixture.output}, once one is recorded. */
  command?: string;
  /** `xcodebuild -version` recorded from that run, or `unobserved`. */
  xcodeVersion: string;
  provenance: 'captured' | 'reported-log-excerpt' | 'shipped-sniff-trigger' | 'invented-shape';
  /** The tool's own stdout/stderr. */
  output: string;
  /** The argv the exec reported, which is never evidence of a cause (#2680). */
  args?: readonly string[];
  /** The device the build targets; a physical iPhone unless the reason is about a simulator. */
  device?: DeviceInfo;
  /**
   * The device's own states. On the `device-readiness` site this is the evidence the preflight reads;
   * on a `build-for-testing` entry it is what the startup carried onto that build, which is the pairing
   * the corroborated disk-image reason depends on (#2683).
   */
  deviceReport?: IosDeviceReadinessReport;
  /** What the pending capture still has to show, and how to reach it. */
  note?: string;
}>;

/** The one command the `device-readiness` site runs, spelled out by `readIosDeviceReadiness`. */
const DEVICE_INFO_DETAILS_COMMAND =
  'xcrun devicectl device info details --device <udid> --json-output <file> --timeout 10';

export const RUNNER_STARTUP_FAILURE_FIXTURES: readonly RunnerStartupFailureFixture[] = [
  {
    id: 'bundle-id-registration-failed',
    reason: 'bundle_identifier_already_registered',
    site: 'build-for-testing',
    xcodeVersion: UNOBSERVED,
    provenance: 'shipped-sniff-trigger',
    output:
      "error: Failed registering bundle identifier \"com.yourname.agentdevice.runner\" with the developer portal (in target 'AgentDeviceRunner' from project 'AgentDeviceRunner')\n** TEST BUILD FAILED **\n",
    note: 'Capture with AGENT_DEVICE_IOS_BUNDLE_ID set to an identifier already registered by another team, and record the `xcodebuild -version` of the machine.',
  },
  {
    id: 'app-id-not-available',
    reason: 'bundle_identifier_already_registered',
    site: 'build-for-testing',
    xcodeVersion: UNOBSERVED,
    provenance: 'shipped-sniff-trigger',
    output:
      "error: App Identifier 'com.yourname.agentdevice.runner' is not available (in target 'AgentDeviceRunner' from project 'AgentDeviceRunner')\n** TEST BUILD FAILED **\n",
    note: 'The second shape of the same cause: no "failed registering" line, so only the two-part "app identifier" + "not available" trigger can name it. Trimmed to the shipped trigger; the real sentence is still unrecorded.',
  },
  {
    id: 'requires-development-team',
    reason: 'signing_no_development_team',
    site: 'build-for-testing',
    xcodeVersion: UNOBSERVED,
    provenance: 'shipped-sniff-trigger',
    output:
      "error: Signing for \"AgentDeviceRunner\" requires a development team (in target 'AgentDeviceRunner' from project 'AgentDeviceRunner')\n** TEST BUILD FAILED **\n",
    note: 'Capture with AGENT_DEVICE_IOS_TEAM_ID unset on a signed-in-but-team-less account.',
  },
  {
    id: 'requires-development-team-message-only',
    reason: 'signing_no_development_team',
    site: 'build-for-testing',
    carrier: 'message-only',
    xcodeVersion: UNOBSERVED,
    provenance: 'shipped-sniff-trigger',
    output:
      "error: Signing for \"AgentDeviceRunner\" requires a development team (in target 'AgentDeviceRunner' from project 'AgentDeviceRunner')",
    note: 'Same text arriving in the thrown message instead of the exec details: the catch wraps a non-AppError with String(err), and the rule still has to see it.',
  },
  {
    id: 'app-identifier-and-availability-in-different-lines',
    reason: 'build_failed_unclassified',
    site: 'build-for-testing',
    xcodeVersion: UNOBSERVED,
    provenance: 'invented-shape',
    output:
      "error: App Identifier 'com.yourname.agentdevice.runner' is invalid (in target 'AgentDeviceRunner' from project 'AgentDeviceRunner')\nnote: The simulator device is not available for this destination\n** TEST BUILD FAILED **\n",
    note: 'The same cross-line hazard the profile rows gave up (#2688 review): one line faults the identifier and another says something is not available, and neither line pairs them. The reason needs both in one sentence, which is what `app-id-not-available` records.',
  },
  {
    id: 'no-profiles-for-bundle-id',
    reason: 'signing_provisioning_profile_missing',
    site: 'build-for-testing',
    command:
      'agent-device prepare ios-runner --platform ios --device <iPhone> --json  # AGENT_DEVICE_IOS_TEAM_ID=ZZZZZZZZZZ, fresh AGENT_DEVICE_IOS_RUNNER_DERIVED_PATH',
    xcodeVersion: 'Xcode 26.2 / Build version 17C52',
    provenance: 'captured',
    output:
      "/Users/thymikee/.t3/worktrees/agent-device/apex-2680/apple/runner/AgentDeviceRunner/AgentDeviceRunner.xcodeproj: error: No Accounts: Add a new account in Accounts settings. (in target 'AgentDeviceRunner' from project 'AgentDeviceRunner')\n/Users/thymikee/.t3/worktrees/agent-device/apex-2680/apple/runner/AgentDeviceRunner/AgentDeviceRunner.xcodeproj: error: No profiles for 'com.callstack.agentdevice.runner' were found: Xcode couldn't find any iOS App Development provisioning profiles matching 'com.callstack.agentdevice.runner'. (in target 'AgentDeviceRunner' from project 'AgentDeviceRunner')\n",
    note: 'Captured on `thymikee-iphone`, iPhone 17 Pro, iOS 27.0. Reached by pointing `AGENT_DEVICE_IOS_TEAM_ID` at a team with no certificate on a machine that is not signed into Xcode, with a fresh derived path so no cached artifact short-circuits the build. One `error:` line per target: the phrase the rule matches is not wrapped, which is the evidence the sibling rows were held for. Note the `No Accounts` line above it names nothing the rule reads — the profile row wins on its own line.',
  },
  {
    id: 'conflicting-provisioning-settings',
    reason: 'build_failed_unclassified',
    site: 'build-for-testing',
    xcodeVersion: UNOBSERVED,
    provenance: 'invented-shape',
    output:
      "error: \"AgentDeviceRunner\" has conflicting provisioning settings (in target 'AgentDeviceRunner' from project 'AgentDeviceRunner')\n** TEST BUILD FAILED **\n",
    note: 'Names a profile while saying the settings disagree, so the profile row must not win. No reason is claimed until a capture proves which lever clears it.',
  },
  {
    id: 'code-signing-required',
    reason: 'signing_unspecified',
    site: 'build-for-testing',
    xcodeVersion: UNOBSERVED,
    provenance: 'shipped-sniff-trigger',
    output:
      "error: Code signing is required for product type 'Application' (in target 'AgentDeviceRunner' from project 'AgentDeviceRunner')\n** TEST BUILD FAILED **\n",
    note: 'Signing is named and nothing above it is: the reason stays unspecified on purpose.',
  },
  {
    id: 'compile-error',
    reason: 'build_failed_unclassified',
    site: 'build-for-testing',
    xcodeVersion: UNOBSERVED,
    provenance: 'invented-shape',
    output:
      "error: cannot find 'AgentDeviceRunnerCommand' in scope (in target 'AgentDeviceRunnerUITests' from project 'AgentDeviceRunner')\n** TEST BUILD FAILED **\n",
    note: 'Any build failure that names no signing fact must keep the cache-recovery hint.',
  },
  {
    id: 'argv-names-a-provisioning-profile',
    reason: 'build_failed_unclassified',
    site: 'build-for-testing',
    xcodeVersion: UNOBSERVED,
    provenance: 'invented-shape',
    output:
      "error: cannot find 'AgentDeviceRunnerCommand' in scope (in target 'AgentDeviceRunnerUITests' from project 'AgentDeviceRunner')\n** TEST BUILD FAILED **\n",
    args: [
      'build-for-testing',
      'PROVISIONING_PROFILE_SPECIFIER=match-development',
      'Provisioning Profile: match-development',
    ],
    note: 'The argv we were asked to run is not xcodebuild evidence: a caller who pinned a profile still gets cache-recovery advice for a compile error (#2680).',
  },
  {
    id: 'scoped-set-destination-not-found',
    reason: 'simulator_set_destination_not_found',
    site: 'build-for-testing',
    command:
      '/Applications/Xcode-26.2.0.app/Contents/Developer/usr/bin/xcodebuild build-for-testing -project /Users/<user>/agent-device/apple/runner/AgentDeviceRunner/AgentDeviceRunner.xcodeproj -scheme AgentDeviceRunner -parallel-testing-enabled NO -maximum-concurrent-test-simulator-destinations 1 -destination "platform=iOS Simulator,id=9DD70D58-C485-4CE5-8743-5FED48468446" -DVTSimulatorSetLocation=/Users/<user>/simulator-sets/empty -derivedDataPath /Users/<user>/runner-derived COMPILER_INDEX_STORE_ENABLE=NO ENABLE_CODE_COVERAGE=NO ONLY_ACTIVE_ARCH=YES ENABLE_PREVIEWS=NO ENABLE_DEBUG_DYLIB=NO -IDEPackageSupportDisableManifestSandbox=1 -IDEPackageSupportDisablePluginExecutionSandbox=1 ENABLE_USER_SCRIPT_SANDBOXING=NO "OTHER_SWIFT_FLAGS=$(inherited) -disable-sandbox" AGENT_DEVICE_IOS_RUNNER_APP_BUNDLE_ID=com.callstack.agentdevice.runner AGENT_DEVICE_IOS_RUNNER_TEST_BUNDLE_ID=com.callstack.agentdevice.runner.uitests',
    xcodeVersion: CAPTURED_DESTINATION_XCODE_VERSION,
    provenance: 'captured',
    output:
      'Command line invocation:\n    /Applications/Xcode-26.2.0.app/Contents/Developer/usr/bin/xcodebuild build-for-testing -project /Users/<user>/agent-device/apple/runner/AgentDeviceRunner/AgentDeviceRunner.xcodeproj -scheme AgentDeviceRunner -parallel-testing-enabled NO -maximum-concurrent-test-simulator-destinations 1 -destination "platform=iOS Simulator,id=9DD70D58-C485-4CE5-8743-5FED48468446" -DVTSimulatorSetLocation=/Users/<user>/simulator-sets/empty -derivedDataPath /Users/<user>/runner-derived COMPILER_INDEX_STORE_ENABLE=NO ENABLE_CODE_COVERAGE=NO ONLY_ACTIVE_ARCH=YES ENABLE_PREVIEWS=NO ENABLE_DEBUG_DYLIB=NO -IDEPackageSupportDisableManifestSandbox=1 -IDEPackageSupportDisablePluginExecutionSandbox=1 ENABLE_USER_SCRIPT_SANDBOXING=NO "OTHER_SWIFT_FLAGS=$(inherited) -disable-sandbox" AGENT_DEVICE_IOS_RUNNER_APP_BUNDLE_ID=com.callstack.agentdevice.runner AGENT_DEVICE_IOS_RUNNER_TEST_BUNDLE_ID=com.callstack.agentdevice.runner.uitests\n\nBuild settings from command line:\n    AGENT_DEVICE_IOS_RUNNER_APP_BUNDLE_ID = com.callstack.agentdevice.runner\n    AGENT_DEVICE_IOS_RUNNER_TEST_BUNDLE_ID = com.callstack.agentdevice.runner.uitests\n    COMPILER_INDEX_STORE_ENABLE = NO\n    ENABLE_CODE_COVERAGE = NO\n    ENABLE_DEBUG_DYLIB = NO\n    ENABLE_PREVIEWS = NO\n    ENABLE_USER_SCRIPT_SANDBOXING = NO\n    ONLY_ACTIVE_ARCH = YES\n    OTHER_SWIFT_FLAGS = $(inherited) -disable-sandbox\n\nResolve Package Graph\n\n\nResolved source packages:\n  agent-device-snapshot-presentation: /Users/<user>/agent-device/apple/snapshot-presentation @ local\n\n2026-09-25 14:05:36.652 xcodebuild[34716:166287301] Writing error result bundle to /var/folders/<tmp>/T/ResultBundle_2026-25-09_14-05-0036.xcresult\nxcodebuild: error: Unable to find a device matching the provided destination specifier:\n\t\t{ platform:iOS Simulator, id:9DD70D58-C485-4CE5-8743-5FED48468446 }\n\n\tThe requested device could not be found because no available devices matched the request.\n\n\tAvailable destinations for the "AgentDeviceRunner" scheme:\n\t\t{ platform:iOS, id:dvtdevice-DVTiPhonePlaceholder-iphoneos:placeholder, name:Any iOS Device }\n\t\t{ platform:iOS Simulator, id:dvtdevice-DVTiOSDeviceSimulatorPlaceholder-iphonesimulator:placeholder, name:Any iOS Simulator Device }\n\t\t{ platform:macOS, name:Any Mac }\n\t\t{ platform:tvOS, id:dvtdevice-DVTiOSDevicePlaceholder-appletvos:placeholder, name:Any tvOS Device }\n\t\t{ platform:tvOS Simulator, id:dvtdevice-DVTiOSDeviceSimulatorPlaceholder-appletvsimulator:placeholder, name:Any tvOS Simulator Device }\n\t\t{ platform:visionOS, id:dvtdevice-DVTiOSDevicePlaceholder-xros:placeholder, name:Any visionOS Device }\n\t\t{ platform:visionOS Simulator, id:dvtdevice-DVTiOSDeviceSimulatorPlaceholder-xrsimulator:placeholder, name:Any visionOS Simulator Device }\n',
    device: {
      ...IOS_SIMULATOR,
      id: CAPTURED_SCOPED_SIMULATOR.udid,
      simulatorSetPath: CAPTURED_SCOPED_SIMULATOR.setWithoutUdid,
    },
    note: "Captured by running the runner build argv agent-device records in runner.log, with `-DVTSimulatorSetLocation` naming a set that does not hold the udid: what a simulator deleted from its scoped set, or an Xcode that stops honoring the key, leaves xcodebuild to report. Destination lines naming this host's Mac, paired iPhone and default-set simulators are left out, and home, checkout and temp paths are placeholders; the rest is verbatim.",
  },
  {
    id: 'default-set-destination-not-found',
    reason: 'build_failed_unclassified',
    site: 'build-for-testing',
    command:
      '/Applications/Xcode-26.2.0.app/Contents/Developer/usr/bin/xcodebuild build-for-testing -project /Users/<user>/agent-device/apple/runner/AgentDeviceRunner/AgentDeviceRunner.xcodeproj -scheme AgentDeviceRunner -parallel-testing-enabled NO -maximum-concurrent-test-simulator-destinations 1 -destination "platform=iOS Simulator,id=9DD70D58-C485-4CE5-8743-5FED48468446" -derivedDataPath /Users/<user>/runner-derived COMPILER_INDEX_STORE_ENABLE=NO ENABLE_CODE_COVERAGE=NO ONLY_ACTIVE_ARCH=YES ENABLE_PREVIEWS=NO ENABLE_DEBUG_DYLIB=NO -IDEPackageSupportDisableManifestSandbox=1 -IDEPackageSupportDisablePluginExecutionSandbox=1 ENABLE_USER_SCRIPT_SANDBOXING=NO "OTHER_SWIFT_FLAGS=$(inherited) -disable-sandbox" AGENT_DEVICE_IOS_RUNNER_APP_BUNDLE_ID=com.callstack.agentdevice.runner AGENT_DEVICE_IOS_RUNNER_TEST_BUNDLE_ID=com.callstack.agentdevice.runner.uitests',
    xcodeVersion: CAPTURED_DESTINATION_XCODE_VERSION,
    provenance: 'captured',
    output:
      'Command line invocation:\n    /Applications/Xcode-26.2.0.app/Contents/Developer/usr/bin/xcodebuild build-for-testing -project /Users/<user>/agent-device/apple/runner/AgentDeviceRunner/AgentDeviceRunner.xcodeproj -scheme AgentDeviceRunner -parallel-testing-enabled NO -maximum-concurrent-test-simulator-destinations 1 -destination "platform=iOS Simulator,id=9DD70D58-C485-4CE5-8743-5FED48468446" -derivedDataPath /Users/<user>/runner-derived COMPILER_INDEX_STORE_ENABLE=NO ENABLE_CODE_COVERAGE=NO ONLY_ACTIVE_ARCH=YES ENABLE_PREVIEWS=NO ENABLE_DEBUG_DYLIB=NO -IDEPackageSupportDisableManifestSandbox=1 -IDEPackageSupportDisablePluginExecutionSandbox=1 ENABLE_USER_SCRIPT_SANDBOXING=NO "OTHER_SWIFT_FLAGS=$(inherited) -disable-sandbox" AGENT_DEVICE_IOS_RUNNER_APP_BUNDLE_ID=com.callstack.agentdevice.runner AGENT_DEVICE_IOS_RUNNER_TEST_BUNDLE_ID=com.callstack.agentdevice.runner.uitests\n\nBuild settings from command line:\n    AGENT_DEVICE_IOS_RUNNER_APP_BUNDLE_ID = com.callstack.agentdevice.runner\n    AGENT_DEVICE_IOS_RUNNER_TEST_BUNDLE_ID = com.callstack.agentdevice.runner.uitests\n    COMPILER_INDEX_STORE_ENABLE = NO\n    ENABLE_CODE_COVERAGE = NO\n    ENABLE_DEBUG_DYLIB = NO\n    ENABLE_PREVIEWS = NO\n    ENABLE_USER_SCRIPT_SANDBOXING = NO\n    ONLY_ACTIVE_ARCH = YES\n    OTHER_SWIFT_FLAGS = $(inherited) -disable-sandbox\n\nResolve Package Graph\n\n\nResolved source packages:\n  agent-device-snapshot-presentation: /Users/<user>/agent-device/apple/snapshot-presentation @ local\n\n2026-09-25 14:04:35.750 xcodebuild[28777:166276731] Writing error result bundle to /var/folders/<tmp>/T/ResultBundle_2026-25-09_14-04-0035.xcresult\nxcodebuild: error: Unable to find a device matching the provided destination specifier:\n\t\t{ platform:iOS Simulator, id:9DD70D58-C485-4CE5-8743-5FED48468446 }\n\n\tThe requested device could not be found because no available devices matched the request.\n\n\tAvailable destinations for the "AgentDeviceRunner" scheme:\n\t\t{ platform:iOS, id:dvtdevice-DVTiPhonePlaceholder-iphoneos:placeholder, name:Any iOS Device }\n\t\t{ platform:iOS Simulator, id:dvtdevice-DVTiOSDeviceSimulatorPlaceholder-iphonesimulator:placeholder, name:Any iOS Simulator Device }\n\t\t{ platform:macOS, name:Any Mac }\n\t\t{ platform:tvOS, id:dvtdevice-DVTiOSDevicePlaceholder-appletvos:placeholder, name:Any tvOS Device }\n\t\t{ platform:tvOS Simulator, id:dvtdevice-DVTiOSDeviceSimulatorPlaceholder-appletvsimulator:placeholder, name:Any tvOS Simulator Device }\n\t\t{ platform:visionOS, id:dvtdevice-DVTiOSDevicePlaceholder-xros:placeholder, name:Any visionOS Device }\n\t\t{ platform:visionOS Simulator, id:dvtdevice-DVTiOSDeviceSimulatorPlaceholder-xrsimulator:placeholder, name:Any visionOS Simulator Device }\n',
    device: { ...IOS_SIMULATOR, id: CAPTURED_SCOPED_SIMULATOR.udid },
    note: "Captured with the same argv and no `-DVTSimulatorSetLocation`, so xcodebuild looked in the default set, which does not hold the udid. The text is the scoped row's, word for word: only the scoped set path on the device tells the two apart. Host destination lines are left out as above.",
  },
  // Narrowed profile rows (#2688 review): each of these requires the profile AND the complaint Xcode
  // attaches to it. The bare phrase alone was the shipped sniffer's trigger and is not evidence, so the
  // negative entry below is what keeps those rows honest.
  {
    id: 'profile-xcode-signing-error',
    reason: 'signing_provisioning_profile_missing',
    site: 'build-for-testing',
    xcodeVersion: UNOBSERVED,
    provenance: 'invented-shape',
    output:
      "error: Provisioning profile \"match-development\" is not a valid provisioning profile (in target 'AgentDeviceRunner' from project 'AgentDeviceRunner')\nError Domain=IDEProvisioningErrorDomain Code=17 \"Provisioning profile 'match-development' is not a valid provisioning profile.\"\n** TEST BUILD FAILED **\n",
    note: "Xcode repeats the profile inside the same line as its IDEProvisioningErrorDomain diagnostics, which is what the row reads: domain on one line and profile on another is two facts, not one complaint. Sentence and domain code are our reconstruction; a capture run has to record the real wording and this entry's xcodeVersion.",
  },
  {
    id: 'profile-does-not-cover-app-id',
    reason: 'signing_provisioning_profile_missing',
    site: 'build-for-testing',
    xcodeVersion: UNOBSERVED,
    provenance: 'invented-shape',
    output:
      "error: Provisioning profile \"match-development\" doesn't include application identifier 'com.yourname.agentdevice.runner' (in target 'AgentDeviceRunner' from project 'AgentDeviceRunner')\n** TEST BUILD FAILED **\n",
    note: 'The installed profile that does not cover this app id. Advice is the same lever, so the same reason is published; wording unrecorded.',
  },
  {
    id: 'profile-expired',
    reason: 'signing_provisioning_profile_missing',
    site: 'build-for-testing',
    xcodeVersion: UNOBSERVED,
    provenance: 'invented-shape',
    output:
      "error: Provisioning profile \"match-development\" has expired (in target 'AgentDeviceRunner' from project 'AgentDeviceRunner')\n** TEST BUILD FAILED **\n",
    note: 'Reinstalling the same profile clears nothing; "a valid profile" in the hint is the operative word. Wording unrecorded.',
  },
  {
    id: 'profile-mentioned-while-compiling',
    reason: 'build_failed_unclassified',
    site: 'build-for-testing',
    xcodeVersion: UNOBSERVED,
    provenance: 'invented-shape',
    output:
      "note: Using provisioning profile \"match-development\" to sign the app bundle (in target 'AgentDeviceRunner' from project 'AgentDeviceRunner')\nerror: cannot find 'AgentDeviceRunnerCommand' in scope (in target 'AgentDeviceRunnerUITests' from project 'AgentDeviceRunner')\n** TEST BUILD FAILED **\n",
    note: 'The hazard the bare `provisioning profile` trigger carried (#2688 review): a failing build can print the profile it used while the failure is a compile error. A benign mention must keep cache-recovery advice; it also says nothing Xcode calls code signing, which is its own honest row.',
  },
  {
    id: 'profile-note-above-an-expired-certificate',
    reason: 'build_failed_unclassified',
    site: 'build-for-testing',
    xcodeVersion: UNOBSERVED,
    provenance: 'invented-shape',
    output:
      "note: Using provisioning profile \"match-development\" to sign the app bundle (in target 'AgentDeviceRunner' from project 'AgentDeviceRunner')\nwarning: The certificate \"Apple Development: Example Dev (ABCD1234)\" has expired.\nerror: cannot find 'AgentDeviceRunnerCommand' in scope (in target 'AgentDeviceRunnerUITests' from project 'AgentDeviceRunner')\n** TEST BUILD FAILED **\n",
    note: 'The cross-line hazard a whole-log AND cannot see (#2688 review): a benign profile note three lines above an unrelated expired-certificate warning. Both phrases are in the captured log and neither qualifies the other, so the profile stays unclassified and the reader keeps cache-recovery advice rather than being sent to replace a profile that is fine.',
  },
  {
    id: 'unclassified-build-on-device-with-image-down',
    reason: 'device_developer_disk_image_unavailable',
    site: 'build-for-testing',
    xcodeVersion: UNOBSERVED,
    provenance: 'invented-shape',
    output:
      "error: cannot find 'AgentDeviceRunnerCommand' in scope (in target 'AgentDeviceRunnerUITests' from project 'AgentDeviceRunner')\n** TEST BUILD FAILED **\n",
    deviceReport: { developerMode: 'enabled', developerDiskImage: 'unavailable' },
    note: 'The corroborated pairing (#2683 review): a build that names no cause, on a phone core read directly as reporting its image down. Naming the image beats cache-recovery advice; the state also travels as details.developerDiskImage.',
  },
  {
    id: 'host-killed-build-on-device-with-image-down',
    reason: 'build_failed_unclassified',
    site: 'build-for-testing',
    carrier: 'host-timeout',
    hostTimeoutMs: 900_000,
    xcodeVersion: UNOBSERVED,
    provenance: 'invented-shape',
    output:
      "note: Using target 'AgentDeviceRunner' for build-for-testing\nbuilding project 'AgentDeviceRunner' toward destination 'Example iPhone'\nCompileSwiftFile normal (in target 'AgentDeviceRunner' from project 'AgentDeviceRunner')\n",
    deviceReport: { developerMode: 'enabled', developerDiskImage: 'unavailable' },
    note: "The build the host killed at its own `buildTimeoutMs`, on a phone reporting its image down (#2690 review). A slow build and a build the device refuses are different facts, and the second one is not available from a command that never finished: the reason stays unclassified with cache-recovery advice, and the image state rides along as a detail only. The shape follows the exec layer's timeout error; the 15-minute budget and the partial log are ours, so no capture stands behind them.",
  },
  {
    id: 'conflicting-settings-on-device-with-image-down',
    reason: 'build_failed_unclassified',
    site: 'build-for-testing',
    xcodeVersion: UNOBSERVED,
    provenance: 'invented-shape',
    output:
      "error: \"AgentDeviceRunner\" has conflicting provisioning settings (in target 'AgentDeviceRunner' from project 'AgentDeviceRunner')\n** TEST BUILD FAILED **\n",
    deviceReport: { developerMode: 'enabled', developerDiskImage: 'unavailable' },
    note: 'The pairing that made the enrichment key on "did a row match" rather than on the unclassified reason (#2690 review): a just-rebooted phone reports its image down while the failure is a settings disagreement a row already looked at and declined to name. The row answer wins and the cache-recovery hint stays; the image state still rides along as a detail.',
  },
  {
    id: 'team-id-failure-on-device-with-image-down',
    reason: 'signing_no_development_team',
    site: 'build-for-testing',
    xcodeVersion: UNOBSERVED,
    provenance: 'shipped-sniff-trigger',
    output:
      "error: Signing for \"AgentDeviceRunner\" requires a development team (in target 'AgentDeviceRunner' from project 'AgentDeviceRunner')\n** TEST BUILD FAILED **\n",
    deviceReport: { developerMode: 'enabled', developerDiskImage: 'unavailable' },
    note: "A build that named its own cause keeps it: a corroborated device state never overwrites xcodebuild's own sentence (#2683).",
  },
  {
    id: 'device-mode-off',
    reason: 'device_developer_mode_disabled',
    site: 'device-readiness',
    command: DEVICE_INFO_DETAILS_COMMAND,
    xcodeVersion: UNOBSERVED,
    provenance: 'invented-shape',
    output: '"developerModeStatus" : "disabled",\n"ddiServicesAvailable" : false,\n',
    deviceReport: { developerMode: 'disabled', developerDiskImage: 'unavailable' },
    note: 'Both states bad, which is what a phone with the toggle off looks like: the toggle has to be the reason named, since it explains the image. No device with the toggle off has been captured.',
  },
  {
    id: 'device-disk-image-down',
    reason: 'device_developer_disk_image_unavailable',
    site: 'device-readiness',
    command: DEVICE_INFO_DETAILS_COMMAND,
    xcodeVersion: UNOBSERVED,
    provenance: 'invented-shape',
    output: '"developerModeStatus" : "enabled",\n"ddiServicesAvailable" : false,\n',
    deviceReport: { developerMode: 'enabled', developerDiskImage: 'unavailable' },
    note: 'The decisive pairing, and the one #2682 used to answer with Developer Mode advice: the toggle is on and only the image is down. It is NOT a pre-build refusal (#2683 review): iOS 17+ mounts the image on demand during build and launch, so this report has to survive to a failure — which is what `unclassified-build-on-device-with-image-down` records. The enabled half is captured on some devices; a device waiting on device support has not been captured.',
  },
  {
    id: 'simulator-service-hub-bless-refused',
    reason: 'simulator_service_hub_unavailable',
    site: 'launch-test-without-building',
    xcodeVersion: 'Xcode 26.6 / Build version 17F113',
    provenance: 'reported-log-excerpt',
    output:
      '2026-10-15 10:23:41.112 xcodebuild[40217:166902] [MT] iOSSimulator: <DVTiOSDevice (0x1234), iPhone, 26.5 (23F770a), abcdef0123456789abcdef0123456789abcdef01> unable to connect to "com.apple.instruments.deviceservice.lockdown"\n' +
      '(Error Domain=DVTiPhoneSimulatorErrorDomain Code=-1 "DTServiceHubClient failed to bless service hub for simulator <name> (<udid>)"\n' +
      "UserInfo={… NSUnderlyingError=… {Error Domain=DTServiceHubClient Code=1 \"'localDeviceConnectionWithError:' failed but didn't provide an error.\"}})\n" +
      '** TEST EXECUTE FAILED **\n' +
      '** BUILD INTERRUPTED **\n',
    note: "Reported on #3449 from two hosts (macOS 27.2 with Xcode 26.6, macOS 27.2 with Xcode 26.5), pasted from `runner.log`. Preserve the public excerpt's line break between the bless sentence and the underlying Code=1 error, including its elisions. The first line uses placeholder device metadata; the report says `** BUILD INTERRUPTED **` follows. Not inducible here: it needs an Xcode older than the host macOS supports, and the AMFI refusal behind it is in the kernel log (`com.apple.DTServiceHub disallowed without correct com.apple.private.amfi.version-restriction entitlement version`).",
  },
  {
    id: 'devtools-security-disabled',
    reason: 'devtools_security_developer_mode_disabled',
    site: 'host-dev-tools-security',
    command: 'DevToolsSecurity -status',
    xcodeVersion: UNOBSERVED,
    provenance: 'shipped-sniff-trigger',
    output: 'Developer mode is currently disabled for development tools.\n',
    note: "Host-side refusal. It says nothing about the device's Developer Mode toggle (#2683 reads that).",
  },
  {
    id: 'runner-listener-port-in-use',
    reason: 'runner_listener_port_in_use',
    site: 'launch-test-without-building',
    xcodeVersion: 'Xcode 27.3 (iOS 18.7.11 physical device)',
    provenance: 'reported-log-excerpt',
    output: [
      'AGENT_DEVICE_RUNNER_HEADLESS_STARTUP=1',
      'AGENT_DEVICE_RUNNER_AUTH=required',
      'AGENT_DEVICE_RUNNER_DESIRED_PORT=54277',
      'AGENT_DEVICE_RUNNER_WAITING',
      '[] nw_path_evaluator_evaluate NECP_CLIENT_ACTION_ADD error [48: Address already in use]',
      '[listener] nw_listener_start_on_queue [L1] nw_path_create_evaluator_for_listener failed',
      'AGENT_DEVICE_RUNNER_LISTENER_FAILED=POSIXErrorCode(rawValue: 48): Address already in use',
      'AGENT_DEVICE_RUNNER_WAIT_RESULT=XCTWaiterResult(rawValue: 1)',
      '** TEST EXECUTE SUCCEEDED **',
      '',
    ].join('\n'),
    note: 'Sanitized runner.log excerpt from a physical iPhone run where NWListener failed to bind the desired port with EADDRINUSE and xcodebuild exited early.',
  },
  {
    id: 'automation-mode-enable-timeout',
    reason: 'runner_automation_mode_stalled',
    site: 'launch-test-without-building',
    xcodeVersion: 'Xcode 27.3 (iOS 18.7.11 physical device)',
    provenance: 'reported-log-excerpt',
    output: [
      '2026-12-27 23:36:09.665885-0800 AgentDeviceRunnerUITests-Runner[603:16866] [Default] Running tests...',
      '2026-12-27 23:37:09.821247-0800 AgentDeviceRunnerUITests-Runner[603:16866] [Default] Failed to initialize for UI testing: Error Domain=com.apple.dt.XCTest.XCTFuture Code=1000 "Timed out while enabling automation mode." UserInfo={NSLocalizedDescription=Timed out while enabling automation mode.}',
      'Testing failed:',
      '\tAgentDeviceRunnerUITests-Runner (603) encountered an error (The test runner failed to initialize for UI testing. (Underlying Error: Timed out while enabling automation mode.))',
      '** TEST EXECUTE FAILED **',
      '',
    ].join('\n'),
    note: 'Sanitized runner.log excerpt from a physical iPhone launch where XCTest waited 60 s for UI Automation approval and exited before the 75 s connect deadline.',
  },
  {
    id: 'testmanagerd-control-session-stalled',
    reason: 'runner_automation_mode_stalled',
    site: 'launch-test-without-building',
    xcodeVersion: 'Xcode 27.3 (iOS 18.7.11 physical device)',
    provenance: 'reported-log-excerpt',
    output: [
      '14:23:52.878 xcodebuild[2300:7245528] Successfully connected to service com.apple.dt.testmanagerd.remote on Core Device device TestPhone (Connected, iOS 18.7.11 22H384, 00000000-0000-0000-0000-000000000000)',
      '14:23:52.879 xcodebuild[2300:7245528] Successfully connected to testmanagerd',
      '14:23:52.879 xcodebuild[2300:7245528] Initiating control session with IDE capabilities: <XCTCapabilities: 0x798a978780>: {',
      '    "report crashes capability" = 3;',
      '}',
      '',
    ].join('\n'),
    note: 'Sanitized testmanagerd.log excerpt from a timed-out physical iPhone launch where testmanagerd accepted the connection and never replied to control-session initiation before the connect deadline.',
  },
];

export function buildForTestingFixtures(): RunnerStartupFailureFixture[] {
  return RUNNER_STARTUP_FAILURE_FIXTURES.filter((fixture) => fixture.site === 'build-for-testing');
}

export function buildFixtureById(id: string): RunnerStartupFailureFixture {
  const fixture = RUNNER_STARTUP_FAILURE_FIXTURES.find((candidate) => candidate.id === id);
  if (!fixture) throw new Error(`no startup failure fixture records ${id}`);
  return fixture;
}

/** A recorded device report, narrowed to the reasons the device can name about itself. */
export type IosDeviceReadinessFixture = RunnerStartupFailureFixture & {
  reason: RunnerDeviceReadinessFailureReason;
  site: 'device-readiness';
  deviceReport: IosDeviceReadinessReport;
};

/** The recorded device reports, which the runner preflight reads instead of any tool's text. */
export function deviceReadinessFixtures(): IosDeviceReadinessFixture[] {
  return RUNNER_STARTUP_FAILURE_FIXTURES.filter(isDeviceReadinessFixture);
}

function isDeviceReadinessFixture(
  fixture: RunnerStartupFailureFixture,
): fixture is IosDeviceReadinessFixture {
  return (
    fixture.site === 'device-readiness' &&
    fixture.deviceReport !== undefined &&
    (RUNNER_DEVICE_READINESS_FAILURE_REASONS as readonly string[]).includes(fixture.reason)
  );
}

/**
 * What the exec layer hands the build-failure catch: for `exec-details` a COMMAND_FAILED carrying
 * the tool's output and the argv in `details` (`execFailureDetails` shape), and for `message-only`
 * the plain `Error` the catch turns into `new AppError('COMMAND_FAILED', String(error))`.
 */
export function buildForTestingExecFailure(
  fixture: RunnerStartupFailureFixture,
  exitCode = 65,
): unknown {
  if ((fixture.carrier ?? 'exec-details') === 'message-only') {
    return new Error(`xcodebuild exited with code ${exitCode}: ${fixture.output}`);
  }
  if (fixture.carrier === 'host-timeout') {
    // The exec layer's own kill-at-deadline error, which `isCommandTimeoutError` answers for.
    const timeoutMs = fixture.hostTimeoutMs ?? 900_000;
    return new AppError('COMMAND_FAILED', `xcodebuild timed out after ${timeoutMs}ms`, {
      cmd: 'xcodebuild',
      args: fixture.args ?? ['build-for-testing'],
      stdout: fixture.output,
      stderr: '',
      timeoutMs,
    });
  }
  return new AppError('COMMAND_FAILED', `xcodebuild exited with code ${exitCode}`, {
    stdout: fixture.output,
    stderr: '',
    exitCode,
    processExitError: true,
    cmd: 'xcodebuild',
    args: fixture.args ?? ['build-for-testing'],
  });
}
