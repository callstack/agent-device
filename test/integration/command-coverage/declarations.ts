import { PUBLIC_COMMANDS } from '@agent-device/command-registry/catalog';
import {
  androidEmulator,
  iosSimulator,
  linux,
  macos,
  tvos,
  web,
  type CommandCoverageDeclaration,
  type CoveragePlatform,
  type PublicCommand,
} from './entries.ts';
import {
  ANDROID_ACTION_BUTTON_RUNTIME_CONTRACT_EVIDENCE,
  ANDROID_AUDIO_CONTRACT_EVIDENCE,
  ANDROID_AUDIT_CONTRACT_EVIDENCE,
  ANDROID_APPLICATION_LIFECYCLE_CONTRACT_EVIDENCE,
  ANDROID_FOLD_RUNTIME_CONTRACT_EVIDENCE,
  ANDROID_HARDWARE_BUTTON_RUNTIME_CONTRACT_EVIDENCE,
  ANDROID_INSTALL_SOURCE_CONTRACT_EVIDENCE,
  ANDROID_LIFECYCLE_CONTRACT_EVIDENCE,
  ANDROID_LOCK_SCREEN_CONTRACT_EVIDENCE,
  ANDROID_PULL_CONTRACT_EVIDENCE,
  ANDROID_SHAKE_RUNTIME_CONTRACT_EVIDENCE,
  ANDROID_TELEPHONY_RUNTIME_CONTRACT_EVIDENCE,
  ANDROID_INPUT_RUNTIME_CONTRACT_EVIDENCE,
  ANDROID_TV_REMOTE_RUNTIME_CONTRACT_EVIDENCE,
  ANDROID_UNINSTALL_CONTRACT_EVIDENCE,
  ANDROID_MEDIA_CONTRACT_EVIDENCE,
  ANDROID_VIEWPORT_RUNTIME_CONTRACT_EVIDENCE,
  ANDROID_VOICEOVER_CONTRACT_EVIDENCE,
  APPLE_ACTION_BUTTON_FACT_EVIDENCE,
  APPLE_HARDWARE_BUTTON_FACT_EVIDENCE,
  APPLE_HOVER_DENIAL_EVIDENCE,
  APPLE_LOCK_SCREEN_FACT_EVIDENCE,
  APPLE_MEDIA_FACT_EVIDENCE,
  APPLE_NAVIGATION_FACTS_EVIDENCE,
  APPLE_SHAKE_FACT_EVIDENCE,
  LINUX_HOVER_DENIAL_EVIDENCE,
  LINUX_PROVIDER_EVIDENCE,
  LINUX_RUNTIME_EVIDENCE,
  TVOS_AUDIO_EVIDENCE,
  TVOS_REMOTE_EVIDENCE,
  WEB_SYSTEM_SURFACE_DENIAL_EVIDENCE,
} from './evidence.ts';

const C = PUBLIC_COMMANDS;

/**
 * Every public command's coverage judgment on all six platforms that classify the catalog.
 *
 * One row per command, six authored fields. No field is derived from another: a command that is
 * live on Android and a known gap on tvOS says so twice, in its own vocabulary each time. The
 * per-platform `Record<PublicCommand, …>` each e2e runner reads is projected from this table at
 * load time (`projectCoverage`), so adding a public command is one edit here rather than six
 * parallel edits in six manifests.
 *
 * A gap row is exactly one of two kinds: a `known-gap` row is owed work and its builder pins the
 * platform's open tracking issue; an `accepted-gap` row states a `reason` for why no evidence lane
 * will cover it and has no tracking issue. `assertCoverageGapRowsAreOwned` enforces both.
 *
 * `satisfies Record<PublicCommand, CommandCoverageDeclaration>` is the exhaustiveness check:
 * a command added to the catalog without a row here fails type-checking, and each platform's
 * coverage smoke test fails the same omission at runtime.
 */
const COMMAND_COVERAGE_DECLARATIONS = {
  [C.artifacts]: {
    androidEmulator: androidEmulator.live(
      'full:observability-artifacts',
      'inventory exposes generated recording and trace artifacts and one download consumes its entry',
    ),
    iosSimulator: iosSimulator.contract(
      'packages/daemon/src/server/__tests__/http-server-artifacts.test.ts',
      'daemon artifact inventory lists artifacts and downloads consume them',
      'daemon inventory exposes a typed non-empty artifact and its downloadable bytes',
    ),
    macos: macos.contract(
      'packages/daemon/src/server/__tests__/http-server-artifacts.test.ts',
      'daemon artifact inventory lists artifacts and downloads consume them',
      'daemon artifact inventory exposes downloadable files for the macOS session tooling',
    ),
    tvos: tvos.gap('No tvOS-specific artifact inventory command evidence exists yet'),
    web: web.contract(
      'packages/daemon/src/server/__tests__/request-router-artifacts-web.test.ts',
      'artifacts lists a daemon-tracked artifact produced during a web session',
      'daemon artifact listing round-trips a tracked artifact for a web-backed session',
    ),
    linux: linux.accepted(
      'No Linux live command creates a downloadable daemon artifact for inventory',
      'The Linux lanes run the local CLI, where command outputs are caller-owned local paths; request finalization inventories a response artifact only when the request carries a client artifact path (remote transport) or it is the sparse-snapshot fallback screenshot, which no Linux lane observes, so a Linux lane cannot produce a downloadable inventory entry without a local-transport product decision.',
    ),
  },
  [C.devices]: {
    androidEmulator: androidEmulator.live(
      'smoke:inventory',
      'selected emulator serial appears in inventory',
    ),
    iosSimulator: iosSimulator.live(
      'smoke:inventory-install',
      'selected simulator UDID appears in inventory',
    ),
    macos: macos.contract(
      'packages/platform-apple/src/inventory.test.ts',
      'Apple inventory projects the host Mac without loading native tools',
      'Apple inventory projects the local macOS host as a desktop device',
    ),
    tvos: tvos.contract(
      'packages/platform-apple/src/simulator-inventory.test.ts',
      'simctl parser keeps available supported runtimes and their target semantics',
      'tvOS simulator inventory preserves the tv target and tvOS Apple-OS identity',
    ),
    web: web.contract(
      'test/integration/provider-scenarios/web-desktop.test.ts',
      'Provider-backed integration web desktop flow uses semantic web provider calls',
      'web inventory returns the established browser target',
    ),
    linux: linux.contract(
      LINUX_PROVIDER_EVIDENCE.path,
      LINUX_PROVIDER_EVIDENCE.test,
      'Linux provider scenario inventories the selected desktop device through the daemon client',
    ),
  },
  [C.capabilities]: {
    androidEmulator: androidEmulator.live(
      'smoke:inventory',
      'typed capability response includes fixture-driving Android commands',
    ),
    iosSimulator: iosSimulator.live(
      'smoke:inventory-install',
      'typed capability response includes fixture-driving commands',
    ),
    macos: macos.contract(
      'packages/daemon/src/sessions/session-lifecycle/internal/__tests__/session-capabilities.test.ts',
      'capabilities preserves session-owned appstate for an active %s session',
      'the capabilities response projects exact runtime facts plus active macOS session state',
    ),
    tvos: tvos.gap('No tvOS-specific capabilities command evidence exists yet'),
    web: web.contract(
      'packages/daemon/src/sessions/session-lifecycle/internal/__tests__/session-capabilities.test.ts',
      'capabilities omits apps when $label runtime facts deny the operation',
      'web capability projection reflects runtime-owned unsupported operations',
    ),
    linux: linux.commandEvidenceLive(
      'the command-evidence lane reads capabilities for the selected Linux desktop',
    ),
  },
  [C.doctor]: {
    androidEmulator: androidEmulator.live(
      'smoke:inventory',
      'doctor discovers the installed fixture package',
    ),
    iosSimulator: iosSimulator.live(
      'smoke:inventory-install',
      'doctor discovers the installed fixture app',
    ),
    macos: macos.accepted(
      'No command-specific macOS doctor evidence exists',
      'The doctor checks are daemon-owned host diagnostics — version, state dir, inventory probes, Metro — pinned platform-neutrally by the daemon doctor tests, and no macOS lane invokes the command: neither the System Settings replay nor the desktop and recording provider scenarios carry a doctor step.',
    ),
    tvos: tvos.gap('No tvOS-specific doctor command evidence exists yet'),
    web: web.contract(
      'packages/platform-web/src/__tests__/doctor.test.ts',
      'web doctor lifecycle check reports live managed Chrome process count',
      'web doctor reports managed browser lifecycle evidence',
    ),
    linux: linux.commandEvidenceLive('the command-evidence lane reads Linux doctor diagnostics'),
  },
  [C.apps]: {
    androidEmulator: androidEmulator.live(
      'smoke:inventory',
      'installed fixture package appears in app inventory',
    ),
    iosSimulator: iosSimulator.live(
      'smoke:inventory-install',
      'installed fixture bundle appears in app inventory',
    ),
    macos: macos.live(
      'provider:macos-desktop',
      'provider-backed app inventory lists macOS applications',
    ),
    tvos: tvos.gap('No tvOS-specific app inventory command evidence exists yet'),
    web: web.contract(
      'packages/daemon/src/sessions/session-lifecycle/internal/__tests__/session-capabilities.test.ts',
      'capabilities omits apps when $label runtime facts deny the operation',
      'web runtime facts keep native app inventory unavailable',
    ),
    linux: linux.contract(
      LINUX_RUNTIME_EVIDENCE.path,
      LINUX_RUNTIME_EVIDENCE.test,
      'Linux runtime facts explicitly report native app inventory unavailable',
    ),
  },
  [C.boot]: {
    androidEmulator: androidEmulator.contract(
      ANDROID_LIFECYCLE_CONTRACT_EVIDENCE,
      'provider scenario asserts typed Android boot result',
    ),
    iosSimulator: iosSimulator.live(
      'full:device-lifecycle',
      'shutdown simulator boots again and inventory confirms it',
    ),
    macos: macos.contract(
      'packages/daemon/src/sessions/handlers/__tests__/session-boot.test.ts',
      'boot rejects the macOS host boot cell after one facts inspection and before binding',
      'macOS boot is refused by the runtime fact before dispatch',
    ),
    tvos: tvos.gap('No tvOS-specific boot command evidence exists yet'),
    web: web.contract(
      'packages/platform-web/src/runtime.test.ts',
      'boot and shutdown report the runtime-owned unavailable readiness fact',
      'the web runtime fact rejects device boot',
    ),
    linux: linux.contract(
      LINUX_RUNTIME_EVIDENCE.path,
      LINUX_RUNTIME_EVIDENCE.test,
      'Linux runtime facts explicitly report boot unavailable for the desktop owner',
    ),
  },
  [C.shutdown]: {
    androidEmulator: androidEmulator.contract(
      ANDROID_LIFECYCLE_CONTRACT_EVIDENCE,
      'provider scenario asserts typed Android shutdown result',
    ),
    iosSimulator: iosSimulator.live(
      'full:device-lifecycle',
      'shutdown succeeds and inventory reports the selected simulator stopped',
    ),
    macos: macos.accepted(
      'No command-specific macOS shutdown evidence exists',
      'The Apple owner declares shutdownTarget unavailable on the macOS leaf (unsupported-platform-leaf): agent-device never powers off the host Mac it runs on, so the command refuses at admission and no lane will observe a successful macOS shutdown.',
    ),
    tvos: tvos.gap('No tvOS-specific shutdown command evidence exists yet'),
    web: web.contract(
      'packages/platform-web/src/runtime.test.ts',
      'boot and shutdown report the runtime-owned unavailable readiness fact',
      'the web runtime fact rejects device shutdown',
    ),
    linux: linux.accepted(
      'No Linux-specific shutdown command evidence exists',
      'The Linux owner declares shutdownTarget unavailable (unsupported-platform-leaf): the Linux desktop is the host machine itself and agent-device never powers off the machine it runs on, so the command refuses at admission and no lane will observe a successful shutdown.',
    ),
  },
  [C.appState]: {
    androidEmulator: androidEmulator.live(
      'smoke:automation-system',
      'Android foreground package changes on Home and returns to the fixture after restoration',
    ),
    iosSimulator: iosSimulator.live(
      'full:lifecycle-system',
      'session-backed state names the fixture bundle and selected simulator',
    ),
    macos: macos.live('replay:system-settings', 'the System Settings replay reads macOS app state'),
    tvos: tvos.gap('No tvOS-specific app-state command evidence exists yet'),
    web: web.contract(
      'packages/platform-web/src/runtime.test.ts',
      'preserves a narrow web provider dump including empty successful entries',
      'web runtime facts keep app state unavailable',
    ),
    linux: linux.contract(
      LINUX_RUNTIME_EVIDENCE.path,
      LINUX_RUNTIME_EVIDENCE.test,
      'Linux runtime facts explicitly report app state unavailable',
    ),
  },
  [C.perf]: {
    androidEmulator: androidEmulator.live(
      'full:observability-artifacts',
      'startup, process memory, and CPU metrics are typed and numeric on the emulator',
    ),
    iosSimulator: iosSimulator.live(
      'full:observability-artifacts',
      'startup duration, resident memory, and CPU usage are typed and numeric',
    ),
    macos: macos.contract(
      'packages/platform-apple/src/runtime.test.ts',
      'classifies the %s leaf explicitly',
      'macOS performance operations are admitted from runtime facts and expose lazy closures',
    ),
    tvos: tvos.gap('No tvOS-specific performance command evidence exists yet'),
    web: web.contract(
      'packages/platform-web/src/runtime.test.ts',
      'preserves a narrow web provider dump including empty successful entries',
      'web runtime facts explicitly report native performance operations unavailable',
    ),
    linux: linux.contract(
      LINUX_RUNTIME_EVIDENCE.path,
      LINUX_RUNTIME_EVIDENCE.test,
      'Linux runtime facts explicitly report native performance operations unavailable',
    ),
  },
  [C.logs]: {
    androidEmulator: androidEmulator.live(
      'full:observability-artifacts',
      'Android logcat starts, exposes a concrete path, and stops cleanly',
    ),
    iosSimulator: iosSimulator.live(
      'full:observability-artifacts',
      'iOS simulator stream starts, exposes its concrete app.log path, and stops',
    ),
    macos: macos.live(
      'provider:macos-desktop',
      'the provider scenario returns the macOS app log path',
    ),
    tvos: tvos.gap('No tvOS-specific app-log command evidence exists yet'),
    web: web.contract(
      'packages/platform-web/src/runtime.test.ts',
      'logs reports the runtime-owned unavailable app-log facts',
      'the web runtime fact rejects native app-log commands',
    ),
    linux: linux.accepted(
      'No Linux-specific app-log command evidence exists',
      'The Linux runtime declares the whole app-log family unavailable (unsupported-platform-leaf) by owner decision: a Linux desktop session has no runtime-owned app log stream, so the command refuses at admission and no lane will observe a Linux app-log stream.',
    ),
  },
  [C.events]: {
    androidEmulator: androidEmulator.live(
      'full:observability-artifacts',
      'paged timeline includes commands from the active Android fixture session',
    ),
    iosSimulator: iosSimulator.live(
      'full:observability-artifacts',
      'timeline contains commands from this session',
    ),
    macos: macos.accepted(
      'No command-specific macOS event timeline evidence exists',
      'The events timeline is daemon-owned session bookkeeping, pinned by request-router-events.test.ts for a daemon-backed web session, and no macOS lane invokes the command: neither the System Settings replay nor the desktop and recording provider scenarios carry an events step.',
    ),
    tvos: tvos.gap('No tvOS-specific session-event command evidence exists yet'),
    web: web.contract(
      'packages/daemon/src/server/__tests__/request-router-events.test.ts',
      'events reads the daemon-owned session timeline for a web-backed session',
      'the session-owned event timeline works the same for a web-backed session as any other platform',
    ),
    linux: linux.commandEvidenceLive(
      'the command-evidence lane reads the event timeline produced by its Linux session',
    ),
  },
  [C.network]: {
    androidEmulator: androidEmulator.contract(
      ANDROID_LIFECYCLE_CONTRACT_EVIDENCE,
      'provider scenario returns typed Android network entries',
    ),
    iosSimulator: iosSimulator.contract(
      'packages/platform-apple/src/network/runtime.test.ts',
      'recovers an empty iOS simulator dump from bounded simctl log history',
      'iOS simulator recovery parses HTTP status, duration, and URL from bounded logs',
    ),
    macos: macos.contract(
      'packages/platform-apple/src/network/runtime.test.ts',
      'parses macOS session app-log traffic without loading simulator recovery',
      'macOS network capture parses HTTP traffic from the session app log',
    ),
    tvos: tvos.gap('No tvOS-specific network command evidence exists yet'),
    web: web.live('network dump returns the fixture GET request and requested headers'),
    linux: linux.contract(
      LINUX_RUNTIME_EVIDENCE.path,
      LINUX_RUNTIME_EVIDENCE.test,
      'Linux runtime facts explicitly report network capture unavailable',
    ),
  },
  [C.audio]: {
    androidEmulator: androidEmulator.contract(
      ANDROID_AUDIO_CONTRACT_EVIDENCE,
      'host audio probing has an Android-emulator session contract',
    ),
    iosSimulator: iosSimulator.contract(
      'packages/daemon/src/sessions/session-observability/internal/__tests__/session-audio.test.ts',
      'audio probe starts host helper for iOS simulator audio',
      'host audio permission and probe lifecycle; ScreenCaptureKit is not available on hosted CI',
    ),
    macos: macos.contract(
      'packages/daemon/src/sessions/session-observability/internal/__tests__/session-audio.test.ts',
      'audio probe start binds once, adopts the durable handle, and answers from it',
      'macOS audio probe starts the ScreenCaptureKit helper and reports its backend',
    ),
    tvos: tvos.contract(
      TVOS_AUDIO_EVIDENCE.path,
      TVOS_AUDIO_EVIDENCE.test,
      'tvOS audio admission follows the host-dependent ScreenCaptureKit capability oracle',
      'host-dependent',
    ),
    web: web.contract(
      'packages/daemon/src/sessions/session-observability/internal/__tests__/session-audio.test.ts',
      'audio probe forwards daemon millisecond timing to the web query operation',
      'web audio probe forwards typed duration and bucket values',
    ),
    linux: linux.contract(
      LINUX_RUNTIME_EVIDENCE.path,
      LINUX_RUNTIME_EVIDENCE.test,
      'Linux runtime facts explicitly report audio probing unavailable',
    ),
  },
  [C.replay]: {
    androidEmulator: androidEmulator.live(
      'full:fixture-replays',
      'the catalog traversal fixture runs through replay without retrying its deterministic flow',
    ),
    iosSimulator: iosSimulator.live(
      'full:fixture-replays',
      'a fixture .ad flow runs through public replay',
    ),
    macos: macos.live(
      'provider:macos-desktop',
      'the provider scenario replays a macOS script in the open app session and its click reaches the scripted runner at the resolved point',
    ),
    tvos: tvos.gap('No tvOS-specific replay command evidence exists yet'),
    web: web.contract(
      'packages/daemon/src/sessions/handlers/__tests__/session-command-replay.test.ts',
      'replay inherits the parent web platform selector for each invoked step',
      'replay re-invokes each recorded step with no platform branch, so a web selector threads through unchanged',
    ),
    linux: linux.commandEvidenceLive(
      'the command-evidence lane replays a dedicated Linux script with a live session',
    ),
  },
  [C.test]: {
    androidEmulator: androidEmulator.live(
      'full:fixture-replays',
      'deterministic fixture suite emits JUnit without retries',
    ),
    iosSimulator: iosSimulator.live(
      'full:fixture-replays',
      'fixture scripts run as a suite with JUnit artifacts',
    ),
    macos: macos.contract(
      'package.json',
      'src/bin.ts test test/integration/replays/macos',
      'the replay-macos CI gate runs the System Settings script through the test command and fails when the suite fails; no macOS lane asserts the JUnit content',
    ),
    tvos: tvos.gap('No tvOS-specific test-suite command evidence exists yet'),
    web: web.accepted(
      'No command-specific web test-suite evidence exists',
      "ReplayTestPlatform = Exclude<PlatformSelector, 'web'> structurally excludes web from the declared-platform filter, so `test --platform web` can never select a script (proven by a regression test in session-command-replay.test.ts); there is no successful web test-suite execution for any lane to observe, and adding web replay-test support is a product decision, not scheduled work.",
    ),
    linux: linux.commandEvidenceLive(
      'the command-evidence lane runs a dedicated Linux script as a test suite',
    ),
  },
  [C.clipboard]: {
    androidEmulator: androidEmulator.contract(
      ANDROID_LIFECYCLE_CONTRACT_EVIDENCE,
      'provider scenario round-trips Android clipboard text',
    ),
    iosSimulator: iosSimulator.live(
      'full:lifecycle-system',
      'Unicode clipboard value round-trips exactly',
    ),
    macos: macos.live(
      'provider:macos-desktop',
      'the provider scenario round-trips desktop clipboard text',
    ),
    tvos: tvos.gap('No tvOS-specific clipboard command evidence exists yet'),
    web: web.contract(
      WEB_SYSTEM_SURFACE_DENIAL_EVIDENCE.path,
      WEB_SYSTEM_SURFACE_DENIAL_EVIDENCE.test,
      'the exact-owner runtime fact rejects native clipboard operations on the web target',
    ),
    linux: linux.contract(
      'packages/platform-linux/src/__tests__/clipboard.test.ts',
      'writeLinuxClipboard pipes the text to xclip on X11',
      'Linux clipboard writes through the supported X11 host-tool seam',
    ),
  },
  [C.voiceover]: {
    androidEmulator: androidEmulator.contract(
      ANDROID_VOICEOVER_CONTRACT_EVIDENCE,
      'Android does not expose VoiceOver',
    ),
    iosSimulator: iosSimulator.contract(
      'packages/platform-apple/src/__tests__/interactor-runner-provider.test.ts',
      'VoiceOver returns the enabled state and observed speech',
      'the iOS runner reports the VoiceOver setting and latest speech',
    ),
    macos: macos.contract(
      APPLE_NAVIGATION_FACTS_EVIDENCE.path,
      APPLE_NAVIGATION_FACTS_EVIDENCE.test,
      'macOS does not expose the iOS VoiceOver operation',
    ),
    tvos: tvos.contract(
      APPLE_NAVIGATION_FACTS_EVIDENCE.path,
      APPLE_NAVIGATION_FACTS_EVIDENCE.test,
      'tvOS does not expose the iOS VoiceOver operation',
    ),
    web: web.contract(
      'packages/platform-web/src/runtime.test.ts',
      'back/home/orientation/tv-remote/keyboard never carried a web capability bucket',
      'the web runtime refuses the native VoiceOver operation',
    ),
    linux: linux.contract(
      LINUX_RUNTIME_EVIDENCE.path,
      LINUX_RUNTIME_EVIDENCE.test,
      'Linux does not bind VoiceOver',
    ),
  },
  [C.keyboard]: {
    androidEmulator: androidEmulator.live(
      'smoke:keyboard-ime',
      'safe dismissal hides keyboard without navigating Back',
    ),
    iosSimulator: iosSimulator.live(
      'smoke:form-input',
      'a Done return key is refused by dismiss untapped and hidden by enter',
    ),
    macos: macos.contract(
      APPLE_NAVIGATION_FACTS_EVIDENCE.path,
      APPLE_NAVIGATION_FACTS_EVIDENCE.test,
      'the exact-owner runtime fact rejects keyboard actions on the macOS AppKit desktop leaf',
    ),
    tvos: tvos.contract(
      APPLE_NAVIGATION_FACTS_EVIDENCE.path,
      APPLE_NAVIGATION_FACTS_EVIDENCE.test,
      'the exact-owner runtime fact rejects keyboard input on the tvOS focus-only leaf',
    ),
    web: web.contract(
      'packages/platform-web/src/runtime.test.ts',
      'back/home/orientation/tv-remote/keyboard never carried a web capability bucket',
      'the exact-owner runtime fact rejects native keyboard operations on the web target',
    ),
    linux: linux.contract(
      LINUX_RUNTIME_EVIDENCE.path,
      LINUX_RUNTIME_EVIDENCE.test,
      'the exact-owner runtime fact rejects native keyboard control on every Linux leaf',
    ),
  },
  [C.install]: {
    androidEmulator: androidEmulator.live(
      'smoke:fixture-bootstrap',
      'public CLI installs cached/repacked fixture APK',
    ),
    iosSimulator: iosSimulator.live(
      'smoke:inventory-install',
      'public CLI installs the cached fixture .app',
    ),
    macos: macos.contract(
      'packages/platform-apple/src/deployment/runtime.test.ts',
      'classifies deployment facts for the %s denominator cell',
      'Apple deployment facts close application installation on the macOS host',
    ),
    tvos: tvos.contract(
      'packages/platform-apple/src/deployment/runtime.test.ts',
      'classifies deployment facts for the %s denominator cell',
      'shared Apple deployment facts admit app installation on tvOS simulators',
    ),
    web: web.contract(
      'packages/platform-web/src/runtime.test.ts',
      'install and reinstall share the runtime-owned unavailable deploy fact',
      'the web runtime fact rejects native app installation',
    ),
    linux: linux.accepted(
      'No Linux-specific application installation command evidence exists',
      'The Linux owner declares the app-deployment family unavailable (unsupported-platform-leaf): a Linux desktop app is launched by name through the desktop interactor and there is no installable package model, so the command refuses at admission and no lane will observe a Linux install.',
    ),
  },
  [C.reinstall]: {
    androidEmulator: androidEmulator.contract(
      ANDROID_LIFECYCLE_CONTRACT_EVIDENCE,
      'provider scenario validates APK and bundle reinstall identities',
    ),
    iosSimulator: iosSimulator.live(
      'full:device-lifecycle',
      'cached fixture is reinstalled with typed bundle identity and app path',
    ),
    macos: macos.contract(
      'packages/platform-apple/src/deployment/runtime.test.ts',
      'classifies deployment facts for the %s denominator cell',
      'Apple deployment facts close application reinstallation on the macOS host',
    ),
    tvos: tvos.contract(
      'packages/platform-apple/src/deployment/runtime.test.ts',
      'classifies deployment facts for the %s denominator cell',
      'shared Apple deployment facts admit the operation used by tvOS install and reinstall',
    ),
    web: web.contract(
      'packages/platform-web/src/runtime.test.ts',
      'install and reinstall share the runtime-owned unavailable deploy fact',
      'the web runtime fact rejects native app reinstallation',
    ),
    linux: linux.accepted(
      'No Linux-specific application reinstallation command evidence exists',
      'Reinstall reuses the app-deployment family the Linux runtime declares unavailable (unsupported-platform-leaf): there is no installable package model for the desktop interactor to reinstall, so the command refuses at admission and no lane will observe a Linux reinstall.',
    ),
  },
  [C.uninstall]: {
    androidEmulator: androidEmulator.contract(
      ANDROID_UNINSTALL_CONTRACT_EVIDENCE,
      'scripted ADB scenario removes an installed package and skips adb for a missing one',
    ),
    iosSimulator: iosSimulator.contract(
      'packages/platform-apple/src/deployment/runtime.test.ts',
      'uninstall on the %s removes an installed bundle and skips a missing one',
      'simctl uninstall dispatch through the shared Apple deployment operations',
    ),
    macos: macos.contract(
      'packages/platform-apple/src/deployment/runtime.test.ts',
      'classifies deployment facts for the %s denominator cell',
      'Apple deployment facts close application uninstall on the macOS host',
    ),
    tvos: tvos.contract(
      'packages/platform-apple/src/deployment/runtime.test.ts',
      'classifies deployment facts for the %s denominator cell',
      'shared Apple deployment facts admit app uninstall on tvOS simulators',
    ),
    web: web.contract(
      'packages/platform-web/src/runtime.test.ts',
      'uninstall reports the runtime-owned unavailable uninstall fact',
      'the web runtime fact rejects native app uninstall',
    ),
    linux: linux.accepted(
      'No Linux-specific application uninstall command evidence exists',
      'Uninstall belongs to the app-deployment family the Linux runtime declares unavailable (unsupported-platform-leaf): a Linux desktop app is launched by name and there is no installed package model to remove, so the command refuses at admission and no lane will observe a Linux uninstall.',
    ),
  },
  [C.mic]: {
    androidEmulator: androidEmulator.contract(
      ANDROID_INPUT_RUNTIME_CONTRACT_EVIDENCE,
      'The Android runtime rejects microphone injection.',
    ),
    iosSimulator: iosSimulator.contract(
      'packages/platform-apple/src/audio/voice-launch.test.ts',
      'local voice %s waits for the selected app and cleans up',
      'Verify audio file delivery through the bundled test app helper with fake Apple tools.',
    ),
    macos: macos.contract(
      'packages/platform-apple/src/audio/microphone.test.ts',
      'only local iOS simulators qualify',
      'The macOS host refuses simulated microphone input.',
    ),
    tvos: tvos.contract(
      'packages/platform-apple/src/audio/microphone.test.ts',
      'only local iOS simulators qualify',
      'tvOS cannot inject microphone input.',
    ),
    web: web.contract(
      'packages/platform-web/src/runtime.test.ts',
      'web sessions refuse simulator microphone input',
      'Web sessions expose no microphone injector.',
    ),
    linux: linux.contract(
      LINUX_RUNTIME_EVIDENCE.path,
      LINUX_RUNTIME_EVIDENCE.test,
      'Linux sessions expose no microphone injector.',
    ),
  },
  [C.push]: {
    androidEmulator: androidEmulator.live(
      'full:lifecycle-system',
      'typed broadcast extras are persisted by the fixture receiver and rendered after refresh',
    ),
    iosSimulator: iosSimulator.contract(
      'packages/platform-apple/src/deployment/runtime.test.ts',
      'exposes only fact-admitted Apple deployment operations',
      'simctl push dispatch through the shared Apple deployment operations; fixture has no notification entitlement or UI oracle',
    ),
    macos: macos.contract(
      'packages/platform-apple/src/deployment/runtime.test.ts',
      'classifies deployment facts for the %s denominator cell',
      'Apple deployment facts close push delivery on the macOS host',
    ),
    tvos: tvos.contract(
      'packages/platform-apple/src/deployment/runtime.test.ts',
      'classifies deployment facts for the %s denominator cell',
      'shared Apple deployment facts admit simulator push notifications for tvOS',
    ),
    web: web.contract(
      'packages/platform-web/src/runtime.test.ts',
      'push reports the runtime-owned unavailable readiness and push facts',
      'the web runtime fact rejects native push notification delivery',
    ),
    linux: linux.accepted(
      'No Linux-specific push delivery command evidence exists',
      'The Linux runtime declares push delivery unavailable (unsupported-platform-leaf): the desktop interactor has no OS push channel to deliver through, so the command refuses at admission and no lane will observe a Linux push delivery.',
    ),
  },
  [C.triggerAppEvent]: {
    androidEmulator: androidEmulator.contract(
      ANDROID_LIFECYCLE_CONTRACT_EVIDENCE,
      'provider scenario validates Android deep-link event delivery',
    ),
    iosSimulator: iosSimulator.live(
      'full:lifecycle-system',
      'custom-scheme event name and JSON payload render in the fixture',
    ),
    macos: macos.contract(
      'packages/daemon/src/execution/app-events.test.ts',
      'trigger-app-event supports macOS and prefers macOS template',
      'macOS app-event dispatch selects the macOS URL template',
    ),
    tvos: tvos.gap('No tvOS-specific app-event command evidence exists yet'),
    web: web.contract(
      WEB_SYSTEM_SURFACE_DENIAL_EVIDENCE.path,
      WEB_SYSTEM_SURFACE_DENIAL_EVIDENCE.test,
      'the exact-owner runtime fact rejects native app-event delivery on the web target',
    ),
    linux: linux.contract(
      LINUX_RUNTIME_EVIDENCE.path,
      LINUX_RUNTIME_EVIDENCE.test,
      'the exact-owner runtime fact rejects native application event delivery on Linux',
    ),
  },
  [C.open]: {
    androidEmulator: androidEmulator.live(
      'smoke:automation-system',
      'cold deep link and normal fixture launch render landmarks',
    ),
    iosSimulator: iosSimulator.live(
      'smoke:automation-input',
      'fixture cold launch and deep route become visible',
    ),
    macos: macos.live(
      'replay:system-settings',
      'the System Settings replay opens the macOS target app',
    ),
    tvos: tvos.contract(
      TVOS_REMOTE_EVIDENCE.path,
      TVOS_REMOTE_EVIDENCE.test,
      'the existing provider scenario launches a tvOS app through the Apple tool provider',
    ),
    web: web.live('the managed browser opens the local fixture page'),
    linux: linux.replayLive('the existing Linux replay opens gnome-calculator'),
  },
  [C.prepare]: {
    androidEmulator: androidEmulator.contract(
      ANDROID_APPLICATION_LIFECYCLE_CONTRACT_EVIDENCE,
      'Android prepare fails closed through its unavailable prepareAppleRunner fact',
    ),
    iosSimulator: iosSimulator.workflowLive(
      '.github/actions/smoke-ios-run/action.yml',
      'Preflight iOS runner through public CLI',
      'cached XCTest runner is prepared once before Settings and fixture suites',
    ),
    macos: macos.live(
      'provider:macos-desktop',
      'the provider scenario prepares the macOS XCTest runner through its lifecycle provider',
    ),
    tvos: tvos.gap('No tvOS-specific runner preparation command evidence exists yet'),
    web: web.contract(
      'packages/platform-web/src/runtime.test.ts',
      'preserves a narrow web provider dump including empty successful entries',
      'web runtime facts keep Apple runner preparation unavailable',
    ),
    linux: linux.contract(
      LINUX_RUNTIME_EVIDENCE.path,
      LINUX_RUNTIME_EVIDENCE.test,
      'Linux runtime facts explicitly report Apple runner preparation unavailable',
    ),
  },
  [C.batch]: {
    androidEmulator: androidEmulator.live(
      'full:observability-artifacts',
      'nested get and is results retain their Android fixture evidence',
    ),
    iosSimulator: iosSimulator.live(
      'full:observability-artifacts',
      'nested get/is results are asserted',
    ),
    macos: macos.live(
      'provider:macos-desktop',
      'the provider scenario batches two reads and gets the filled field value back from the scripted runner',
    ),
    tvos: tvos.gap('No tvOS-specific batch command evidence exists yet'),
    web: web.contract(
      'packages/daemon/src/sessions/session-lifecycle/internal/__tests__/session-devices-batch-runtime.test.ts',
      'batch step forwards the parent web platform selector to each invoked step',
      'batch re-invokes each step through the normal dispatcher with no platform branch, so a web selector threads through unchanged',
    ),
    linux: linux.commandEvidenceLive(
      'the command-evidence lane executes two live Linux read steps',
    ),
  },
  [C.close]: {
    androidEmulator: androidEmulator.live(
      'smoke:capture-close',
      'session inventory proves fixture lease removal',
    ),
    iosSimulator: iosSimulator.live(
      'smoke:capture-close',
      'session inventory proves the app lease is removed',
    ),
    macos: macos.contract(
      'packages/platform-apple/src/lifecycle-relaunch-close.test.ts',
      'close finalization releases the runner before it dismisses close alerts',
      'macOS close stops the runner and then dismisses automation state; the daemon close tests own the session deletion',
    ),
    tvos: tvos.contract(
      TVOS_REMOTE_EVIDENCE.path,
      TVOS_REMOTE_EVIDENCE.test,
      'the existing provider scenario terminates the tvOS app and releases the session',
    ),
    web: web.live('close releases the managed browser session during smoke cleanup'),
    linux: linux.contract(
      LINUX_PROVIDER_EVIDENCE.path,
      LINUX_PROVIDER_EVIDENCE.test,
      'Linux provider scenario closes the calculator and observes the desktop close call',
    ),
  },
  [C.snapshot]: {
    androidEmulator: androidEmulator.live(
      'smoke:automation-system',
      'interactive tree exposes Android resource-id fixture nodes',
    ),
    iosSimulator: iosSimulator.live(
      'smoke:automation-input',
      'scoped interactive tree includes the stable fixture title',
    ),
    macos: macos.live(
      'replay:system-settings',
      'the System Settings replay captures interactive macOS accessibility snapshots',
    ),
    tvos: tvos.gap('No tvOS-specific snapshot command evidence exists yet'),
    web: web.live('interactive snapshot exposes the fixture ready marker and form controls'),
    linux: linux.replayLive('the existing Linux replay captures the calculator accessibility tree'),
  },
  [C.diff]: {
    androidEmulator: androidEmulator.live(
      'smoke:automation-system',
      'snapshot diff observes the Automation-to-Settings transition',
    ),
    iosSimulator: iosSimulator.live(
      'smoke:form-input',
      'snapshot diff observes a form state mutation',
    ),
    macos: macos.live(
      'provider:macos-desktop',
      'the provider scenario diffs the scripted app window and sees only the typed field change',
    ),
    tvos: tvos.gap('No tvOS-specific snapshot-diff command evidence exists yet'),
    web: web.contract(
      'packages/platform-web/src/runtime.test.ts',
      'diff shares the admitted captureSnapshot fact that live snapshot and diff both require',
      'web diff shares the browser-admitted snapshot capture that backs the live snapshot command',
    ),
    linux: linux.commandEvidenceLive(
      'the command-evidence lane observes a non-empty calculator snapshot mutation',
    ),
  },
  [C.audit]: {
    androidEmulator: androidEmulator.contract(
      ANDROID_AUDIT_CONTRACT_EVIDENCE,
      'audit converts captured pixels to dp with the captured display density',
    ),
    iosSimulator: iosSimulator.contract(
      'test/integration/provider-scenarios/ios-audit.test.ts',
      'Provider-backed integration audit publishes pinned finding refs and keeps stale plain refs refused',
      'audit publishes pinned finding refs the next press accepts and keeps stale plain refs refused',
    ),
    macos: macos.live(
      'provider:macos-desktop',
      'the provider scenario audits the scripted app window, reports its unnamed control and leaves target size unchecked',
    ),
    tvos: tvos.gap('No tvOS audit evidence exists yet'),
    web: web.contract(
      'packages/capture-kit/src/snapshot/__tests__/snapshot-audit.test.ts',
      'audits web ARIA roles for names and coverage but not size',
      'audit reads web ARIA roles for names and coverage and reports a size limitation',
    ),
    linux: linux.accepted(
      'No Linux-specific audit evidence exists',
      'Linux rects carry no point or dp unit, so audit would check only names and coverage there, and no lane observes Linux audit findings.',
    ),
  },
  [C.wait]: {
    androidEmulator: androidEmulator.live(
      'smoke:automation-system',
      'wait observes durable fixture landmarks',
    ),
    iosSimulator: iosSimulator.live(
      'smoke:automation-input',
      'polling observes durable fixture state',
    ),
    macos: macos.live(
      'replay:system-settings',
      'the System Settings replay waits for named macOS UI state',
    ),
    tvos: tvos.gap('No tvOS-specific wait command evidence exists yet'),
    web: web.live('wait observes ready text and post-interaction fixture state'),
    linux: linux.replayLive(
      'the existing Linux replay waits for an observable calculator landmark',
    ),
  },
  [C.alert]: {
    androidEmulator: androidEmulator.live(
      'smoke:automation-system',
      'native alert actions update fixture-visible results',
    ),
    iosSimulator: iosSimulator.live(
      'smoke:automation-input',
      'native alert get, dismiss, and accept update the app',
    ),
    macos: macos.live(
      'provider:macos-desktop',
      'the provider scenario reads, accepts, and dismisses the macOS automation alert',
    ),
    tvos: tvos.gap('No tvOS-specific alert command evidence exists yet'),
    web: web.contract(
      WEB_SYSTEM_SURFACE_DENIAL_EVIDENCE.path,
      WEB_SYSTEM_SURFACE_DENIAL_EVIDENCE.test,
      'the exact-owner runtime fact rejects native alert handling on the web target',
    ),
    linux: linux.contract(
      LINUX_RUNTIME_EVIDENCE.path,
      LINUX_RUNTIME_EVIDENCE.test,
      'the exact-owner runtime fact rejects native alert handling on Linux',
    ),
  },
  [C.settings]: {
    androidEmulator: androidEmulator.live(
      'full:lifecycle-system',
      'Android grant and deny permission transitions are observed by the fixture',
    ),
    iosSimulator: iosSimulator.live(
      'full:lifecycle-system',
      'appearance changes are visible in useColorScheme and restored',
    ),
    macos: macos.live(
      'provider:macos-desktop',
      'the provider scenario changes macOS appearance and permissions through the helper',
    ),
    tvos: tvos.gap('No tvOS-specific settings command evidence exists yet'),
    web: web.contract(
      WEB_SYSTEM_SURFACE_DENIAL_EVIDENCE.path,
      WEB_SYSTEM_SURFACE_DENIAL_EVIDENCE.test,
      'the exact-owner runtime fact rejects native device settings on the web target',
    ),
    linux: linux.contract(
      LINUX_RUNTIME_EVIDENCE.path,
      LINUX_RUNTIME_EVIDENCE.test,
      'the exact-owner runtime fact rejects native device settings on Linux',
    ),
  },
  [C.reactNative]: {
    androidEmulator: androidEmulator.contract(
      ANDROID_LIFECYCLE_CONTRACT_EVIDENCE,
      'provider scenario returns Android overlay dismissal state',
    ),
    iosSimulator: iosSimulator.live(
      'full:observability-artifacts',
      'Release fixture returns typed detected=false and dismissed=false overlay state',
    ),
    macos: macos.accepted(
      'No command-specific macOS React Native inspection evidence exists',
      "react-native dismiss-overlay only answers meaningfully on a surface that carries a React Native overlay, the repository's React Native overlay evidence runs on iOS simulators and Android emulators, and no macOS lane invokes the command: neither the System Settings replay nor the desktop and recording provider scenarios carry a react-native step.",
    ),
    tvos: tvos.gap('No tvOS-specific React Native inspection command evidence exists yet'),
    // R61: no owner fact refuses this command on a browser — its whole device work is one bound
    // `tapPoint` the web target admits — so it now runs and reports that no overlay is present.
    web: web.contract(
      'packages/platform-web/src/runtime.test.ts',
      'press shares the admitted tapPoint fact that live click, press and react-native require',
      'React Native overlay dismissal binds the same browser tap the live click command does',
    ),
    // R61: no owner fact refuses this command on Linux — its whole device work is one bound
    // `tapPoint`, the same cell the live click leg uses — so it now runs and reports truthfully
    // that no React Native overlay is present on a GTK desktop.
    linux: linux.contract(
      LINUX_PROVIDER_EVIDENCE.path,
      LINUX_PROVIDER_EVIDENCE.test,
      'React Native overlay dismissal binds the same desktop tap the press leg does',
    ),
  },
  [C.record]: {
    androidEmulator: androidEmulator.live(
      'full:observability-artifacts',
      'short visible fixture mutation produces a non-empty playable Android MP4',
    ),
    iosSimulator: iosSimulator.live(
      'smoke:capture-close',
      'active-session recording captures a visible mutation into a playable MP4',
    ),
    macos: macos.live(
      'provider:macos-recording',
      'the provider scenario records and finalizes a playable macOS MP4',
    ),
    tvos: tvos.gap('No tvOS-specific recording command evidence exists yet'),
    web: web.contract(
      'test/integration/provider-scenarios/web-desktop.test.ts',
      'start web recording',
      'web recording starts and stops through the scoped provider',
    ),
    linux: linux.accepted(
      'No Linux-specific recording command evidence exists',
      'The Linux runtime declares the screen-recording family unavailable (unsupported-platform-leaf): there is no Linux capture pipeline, so the command refuses at admission and no lane will produce a playable Linux recording.',
    ),
  },
  [C.trace]: {
    androidEmulator: androidEmulator.live(
      'full:observability-artifacts',
      'a visible fixture mutation creates non-empty trace diagnostics at the requested path',
    ),
    iosSimulator: iosSimulator.live(
      'full:observability-artifacts',
      'typed start/stop lifecycle retains the requested path and captures non-empty diagnostics',
    ),
    macos: macos.accepted(
      'No command-specific macOS trace evidence exists',
      'trace never binds a device runtime: handleTraceCommand carries no bindDevice or inspectFacts call, its start/stop bookkeeping is pinned by the daemon trace-runtime tests, and no macOS lane invokes the command: neither the System Settings replay nor the desktop and recording provider scenarios carry a trace step.',
    ),
    tvos: tvos.gap('No tvOS-specific trace command evidence exists yet'),
    web: web.contract(
      'packages/daemon/src/sessions/handlers/__tests__/trace-runtime.test.ts',
      'starts and stops one trace through the session-owned trace slot on a web session',
      'session-scoped trace start/stop bookkeeping works the same for a web session as any other platform',
    ),
    linux: linux.accepted(
      'No Linux-specific trace command evidence exists',
      'trace never binds a device runtime: handleTraceCommand carries no bindDevice or inspectFacts call and its start/stop bookkeeping is pinned by the daemon trace-runtime tests, and no Linux lane invokes the command: neither the replay script nor the command-evidence lane carries a trace step.',
    ),
  },
  [C.find]: {
    androidEmulator: androidEmulator.live(
      'smoke:automation-system',
      'find observes the automation landmark',
    ),
    iosSimulator: iosSimulator.live(
      'smoke:automation-input',
      'find reports the automation heading',
    ),
    macos: macos.live(
      'provider:macos-desktop',
      'the provider scenario finds the search field of the scripted app window by label',
    ),
    tvos: tvos.gap('No tvOS-specific find command evidence exists yet'),
    web: web.live('find locates the ready marker through text and selector expressions'),
    linux: linux.commandEvidenceLive('the command-evidence lane resolves a live AT-SPI role match'),
  },
  [C.click]: {
    androidEmulator: androidEmulator.live(
      'smoke:automation-system',
      'resource-id selector opens fixture controls',
    ),
    iosSimulator: iosSimulator.live(
      'smoke:automation-input',
      'selector click opens the automation lab',
    ),
    macos: macos.live(
      'replay:system-settings',
      'the System Settings replay clicks a named macOS control',
    ),
    tvos: tvos.gap('No tvOS-specific click command evidence exists yet'),
    web: web.live('click changes the fixture status to Submitted'),
    // Promoted from command-contract to live: the desktop replay now clicks a resolved digit
    // button on real Linux hardware and the downstream wait only passes if the click landed
    // (formerly missed — AT-SPI extents were computed screen-absolute-wrong under GTK4; see
    // packages/platform-linux/linux/atspi-dump.py).
    linux: linux.replayLive('the Linux desktop replay clicks a resolved calculator digit button'),
  },
  [C.fill]: {
    androidEmulator: androidEmulator.live(
      'smoke:form-input',
      'replacement form text is read back from Android UI',
    ),
    iosSimulator: iosSimulator.live(
      'smoke:form-input',
      'replacement text is read back from the fixture input',
    ),
    macos: macos.live(
      'provider:macos-desktop',
      'the provider scenario sends a replacing text entry at the field point to the scripted runner, and a later get reads the scripted value back',
    ),
    tvos: tvos.gap('No tvOS-specific fill command evidence exists yet'),
    web: web.live('fill updates the accessible email value and fixture status'),
    linux: linux.contract(
      LINUX_PROVIDER_EVIDENCE.path,
      LINUX_PROVIDER_EVIDENCE.test,
      'Linux provider scenario fills both a snapshot ref and coordinate target',
    ),
  },
  [C.longPress]: {
    androidEmulator: androidEmulator.live(
      'smoke:automation-system',
      '800ms hold increments durable fixture counter',
    ),
    iosSimulator: iosSimulator.live(
      'smoke:automation-input',
      'an 800ms hold increments the durable long-press counter',
    ),
    macos: macos.gap(
      'An 800ms hold on macOS 27.3.1 answered "Tapped" and the app did not react (live run in #6106), so no evidence shows a macOS long press taking effect',
    ),
    tvos: tvos.gap('No tvOS-specific long-press command evidence exists yet'),
    web: web.contract(
      'packages/platform-web/src/runtime.ts',
      'longPress: holdUnavailable',
      'the web runtime fact declines the timed hold as a platform leaf',
    ),
    linux: linux.contract(
      LINUX_PROVIDER_EVIDENCE.path,
      LINUX_PROVIDER_EVIDENCE.test,
      'Linux provider scenario executes a coordinate long press',
    ),
  },
  [C.hover]: {
    androidEmulator: androidEmulator.contract(
      ANDROID_INPUT_RUNTIME_CONTRACT_EVIDENCE,
      'Android runtime facts reject hover with the pointer-only web contract hint',
    ),
    iosSimulator: iosSimulator.contract(
      APPLE_HOVER_DENIAL_EVIDENCE.path,
      APPLE_HOVER_DENIAL_EVIDENCE.test,
      'the Apple runtime fact rejects hover, a pointer-only web contract',
    ),
    macos: macos.contract(
      APPLE_HOVER_DENIAL_EVIDENCE.path,
      APPLE_HOVER_DENIAL_EVIDENCE.test,
      'the Apple runtime fact rejects pointer-only hover input on macOS',
    ),
    tvos: tvos.contract(
      APPLE_HOVER_DENIAL_EVIDENCE.path,
      APPLE_HOVER_DENIAL_EVIDENCE.test,
      'the Apple runtime fact rejects pointer-only hover input on tvOS',
    ),
    web: web.contract(
      'test/integration/provider-scenarios/web-desktop.test.ts',
      'hover submit ref',
      'web hover moves the pointer through the provider element handle',
    ),
    linux: linux.contract(
      LINUX_HOVER_DENIAL_EVIDENCE.path,
      LINUX_HOVER_DENIAL_EVIDENCE.test,
      'the Linux runtime fact rejects pointer-only hover input',
    ),
  },
  [C.press]: {
    androidEmulator: androidEmulator.live(
      'smoke:automation-system',
      'semantic press updates durable fixture input state',
    ),
    iosSimulator: iosSimulator.live(
      'smoke:automation-input',
      'semantic press updates a durable input canary',
    ),
    macos: macos.live(
      'provider:macos-desktop',
      'the provider scenario presses a snapshot ref through the macOS helper',
    ),
    tvos: tvos.gap('No tvOS-specific press command evidence exists yet'),
    web: web.contract(
      'packages/platform-web/src/runtime.test.ts',
      'press shares the admitted tapPoint fact that live click, press and react-native require',
      'web press shares the browser-admitted tap operation that backs the live click command',
    ),
    linux: linux.contract(
      LINUX_PROVIDER_EVIDENCE.path,
      LINUX_PROVIDER_EVIDENCE.test,
      'Linux provider scenario presses a snapshot ref and coordinate target',
    ),
  },
  [C.type]: {
    androidEmulator: androidEmulator.live(
      'smoke:form-input',
      'typed suffix is read back from focused Android field',
    ),
    iosSimulator: iosSimulator.live(
      'smoke:form-input',
      'AX-independent first-responder typing appends and is read back from a focused fixture field',
    ),
    macos: macos.live(
      'provider:macos-desktop',
      'the provider scenario sends an appending text entry to the scripted runner and the diff shows the typed text',
    ),
    tvos: tvos.gap('No tvOS-specific type command evidence exists yet'),
    web: web.contract(
      'test/integration/provider-scenarios/web-desktop.test.ts',
      'type suffix',
      'web type appends text to the focused field through the provider',
    ),
    // Promoted from command-contract to live: GTK4 gnome-calculator's entry previously exposed no
    // Text-interface content to selectors (a PyGObject binding call-pattern bug — see
    // packages/platform-linux/linux/atspi-dump.py), so no tree-level assertion could hold. Fixed,
    // so the desktop replay's
    // typed calculation now has a real wait assertion on the computed result.
    linux: linux.replayLive(
      'the Linux desktop replay types a calculation and its result is selectable',
    ),
  },
  [C.get]: {
    androidEmulator: androidEmulator.live(
      'smoke:automation-system',
      'get returns fixture automation canary text',
    ),
    iosSimulator: iosSimulator.live(
      'smoke:automation-input',
      'get returns automation canary text/attributes',
    ),
    macos: macos.live(
      'provider:macos-desktop',
      'the provider scenario reads snapshot-ref text from the macOS helper',
    ),
    tvos: tvos.gap('No tvOS-specific get command evidence exists yet'),
    web: web.live('get reads the ready marker text from the fixture'),
    linux: linux.contract(
      LINUX_PROVIDER_EVIDENCE.path,
      LINUX_PROVIDER_EVIDENCE.test,
      'Linux provider scenario reads the pressed snapshot ref text',
    ),
  },
  [C.is]: {
    androidEmulator: androidEmulator.live(
      'smoke:automation-system',
      'visible predicate passes and absent observes the unmounted Android modal control',
    ),
    iosSimulator: iosSimulator.live(
      'smoke:automation-input',
      'visible/editable predicates pass and absent observes the unmounted sheet control',
    ),
    macos: macos.live(
      'replay:system-settings',
      'the System Settings replay asserts a named macOS control exists',
    ),
    tvos: tvos.gap('No tvOS-specific predicate command evidence exists yet'),
    web: web.live('is visible passes for the Submit order control'),
    linux: linux.replayLive('the existing Linux replay verifies a calculator landmark exists'),
  },
  [C.back]: {
    androidEmulator: androidEmulator.live(
      'smoke:automation-system',
      'back returns from automation to the Settings tab',
    ),
    iosSimulator: iosSimulator.live(
      'smoke:automation-input',
      'back navigation returns from the automation route',
    ),
    macos: macos.live(
      'replay:system-settings',
      'the System Settings replay returns from the About pane',
    ),
    tvos: tvos.contract(
      TVOS_REMOTE_EVIDENCE.path,
      TVOS_REMOTE_EVIDENCE.test,
      'the existing provider scenario maps Back to the tvOS Menu remote press',
    ),
    web: web.contract(
      'packages/platform-web/src/runtime.test.ts',
      'back/home/orientation/tv-remote/keyboard never carried a web capability bucket',
      'the exact-owner runtime fact rejects native back navigation on the web target',
    ),
    linux: linux.contract(
      LINUX_PROVIDER_EVIDENCE.path,
      LINUX_PROVIDER_EVIDENCE.test,
      'Linux provider scenario dispatches Alt+Left through the semantic input provider',
    ),
  },
  [C.gesture]: {
    androidEmulator: androidEmulator.live(
      'full:fixture-replays',
      'helper-backed one- and two-pointer gestures produce every fixture transform effect',
    ),
    iosSimulator: iosSimulator.live(
      'full:fixture-replays',
      'fixture gesture counters prove pan/fling/pinch/rotate',
    ),
    macos: macos.contract(
      'packages/platform-apple/src/interactions.test.ts',
      'performGestureApple composes macOS one-contact plans with the drag executor',
      'macOS gesture dispatch preserves the one-contact drag plan',
    ),
    tvos: tvos.contract(
      'src/platform-runtime-gateway-gesture-admission.test.ts',
      'TV, spatial, watch, desktop, Linux, and web gesture policy stays explicit',
      'the typed Apple gesture policy refuses tvOS multi-touch while preserving the narrower gesture contract',
    ),
    // R52/R54: the web refusal moved from the capability matrix to the web owner's own gesture
    // facts, so the evidence is the cell test rather than a mechanical matrix denial.
    web: web.contract(
      'packages/platform-web/src/runtime.test.ts',
      'admits web scrolling and refuses every gesture tier',
      'the web runtime owner declares every gesture tier unavailable',
    ),
    linux: linux.contract(
      LINUX_PROVIDER_EVIDENCE.path,
      LINUX_PROVIDER_EVIDENCE.test,
      'Linux provider scenario executes a single-pointer pan through the semantic drag provider',
    ),
  },
  [C.home]: {
    androidEmulator: androidEmulator.live(
      'smoke:automation-system',
      'Home changes Android foreground evidence before the fixture is restored',
    ),
    iosSimulator: iosSimulator.live(
      'full:lifecycle-system',
      'fixture AppState becomes non-active and system pixels replace foreground pixels',
    ),
    macos: macos.contract(
      APPLE_NAVIGATION_FACTS_EVIDENCE.path,
      APPLE_NAVIGATION_FACTS_EVIDENCE.test,
      'the exact-owner runtime fact rejects mobile Home navigation on the macOS leaf, which drives an already-running app with no springboard',
    ),
    tvos: tvos.contract(
      TVOS_REMOTE_EVIDENCE.path,
      TVOS_REMOTE_EVIDENCE.test,
      'the existing provider scenario maps Home to the tvOS Home remote press',
    ),
    web: web.contract(
      'packages/platform-web/src/runtime.test.ts',
      'back/home/orientation/tv-remote/keyboard never carried a web capability bucket',
      'the exact-owner runtime fact rejects native Home navigation on the web target',
    ),
    linux: linux.contract(
      LINUX_PROVIDER_EVIDENCE.path,
      LINUX_PROVIDER_EVIDENCE.test,
      'Linux provider scenario dispatches Super+D through the semantic input provider',
    ),
  },
  [C.tvRemote]: {
    androidEmulator: androidEmulator.contract(
      ANDROID_TV_REMOTE_RUNTIME_CONTRACT_EVIDENCE,
      'Android tv-remote admission is owned by its exact-owner runtime fact: available only for a real Android TV target, not the mobile emulator',
    ),
    iosSimulator: iosSimulator.contract(
      APPLE_NAVIGATION_FACTS_EVIDENCE.path,
      APPLE_NAVIGATION_FACTS_EVIDENCE.test,
      'tv-remote admission is owned by its exact-owner runtime fact: available only for the tvOS leaf, not the iOS mobile simulator',
    ),
    macos: macos.contract(
      APPLE_NAVIGATION_FACTS_EVIDENCE.path,
      APPLE_NAVIGATION_FACTS_EVIDENCE.test,
      'the exact-owner runtime fact admits TV remote input only for the tvOS leaf, not macOS',
    ),
    tvos: tvos.contract(
      APPLE_NAVIGATION_FACTS_EVIDENCE.path,
      APPLE_NAVIGATION_FACTS_EVIDENCE.test,
      'the exact-owner runtime fact admits tv-remote for the tvOS leaf, which drives navigation through XCUIRemote presses',
    ),
    web: web.contract(
      'packages/platform-web/src/runtime.test.ts',
      'back/home/orientation/tv-remote/keyboard never carried a web capability bucket',
      'the exact-owner runtime fact rejects TV remote input on the web target',
    ),
    linux: linux.contract(
      LINUX_RUNTIME_EVIDENCE.path,
      LINUX_RUNTIME_EVIDENCE.test,
      'the exact-owner runtime fact rejects TV remote input on every Linux leaf',
    ),
  },
  [C.orientation]: {
    androidEmulator: androidEmulator.live(
      'smoke:automation-system',
      'fixture window state observes landscape then portrait Android rotation',
    ),
    iosSimulator: iosSimulator.live(
      'full:lifecycle-system',
      'native runner reads back exact landscape-left and portrait device states',
    ),
    macos: macos.contract(
      APPLE_NAVIGATION_FACTS_EVIDENCE.path,
      APPLE_NAVIGATION_FACTS_EVIDENCE.test,
      'the exact-owner runtime fact rejects device orientation changes on the macOS leaf',
    ),
    tvos: tvos.contract(
      APPLE_NAVIGATION_FACTS_EVIDENCE.path,
      APPLE_NAVIGATION_FACTS_EVIDENCE.test,
      'the exact-owner runtime fact rejects device orientation changes on the tvOS leaf',
    ),
    web: web.contract(
      'packages/platform-web/src/runtime.test.ts',
      'back/home/orientation/tv-remote/keyboard never carried a web capability bucket',
      'the exact-owner runtime fact rejects native orientation changes on the web target',
    ),
    linux: linux.contract(
      LINUX_RUNTIME_EVIDENCE.path,
      LINUX_RUNTIME_EVIDENCE.test,
      'the exact-owner runtime fact rejects native orientation changes on every Linux leaf',
    ),
  },
  [C.scroll]: {
    androidEmulator: androidEmulator.live(
      'full:fixture-replays',
      'edge-aware catalog traversal reaches its footer and safely rediscovers the top',
    ),
    iosSimulator: iosSimulator.live(
      'full:lifecycle-system',
      'bottom-edge traversal executes a live scroll pass and reports the reached edge',
    ),
    macos: macos.live(
      'provider:macos-desktop',
      'the provider scenario maps desktop scrolling to the macOS wheel runner command',
    ),
    tvos: tvos.contract(
      TVOS_REMOTE_EVIDENCE.path,
      TVOS_REMOTE_EVIDENCE.test,
      'the existing provider scenario maps tvOS scroll direction to a remote press',
    ),
    web: web.contract(
      'test/integration/provider-scenarios/web-desktop.test.ts',
      'scroll by pixels',
      'web scroll moves the provider-backed page by the requested pixels',
    ),
    linux: linux.contract(
      'packages/platform-linux/src/__tests__/input-actions.test.ts',
      'scrollLinux uses ydotool mousemove --wheel for vertical scroll',
      'Linux scroll dispatch uses the Wayland ydotool wheel primitive',
    ),
  },
  [C.swipe]: {
    androidEmulator: androidEmulator.live(
      'full:fixture-replays',
      'direct fixture swipe moves the catalog before edge-aware recovery',
    ),
    iosSimulator: iosSimulator.live(
      'full:fixture-replays',
      'fixture direction canary proves both compact-safe directional swipes move content',
    ),
    macos: macos.live(
      'provider:macos-desktop',
      'the provider scenario sends the swipe to the scripted runner as a drag between the requested points',
    ),
    tvos: tvos.gap('No tvOS-specific swipe command evidence exists yet'),
    web: web.contract(
      'packages/platform-web/src/runtime.test.ts',
      'admits web scrolling and refuses every gesture tier',
      'swipe shares the gesture tiers the web runtime owner declares unavailable',
    ),
    linux: linux.commandEvidenceLive('the command-evidence lane dispatches a coordinate swipe'),
  },
  [C.focus]: {
    androidEmulator: androidEmulator.live(
      'smoke:form-input',
      'snapshot-derived Android field point receives typed text',
    ),
    iosSimulator: iosSimulator.live(
      'smoke:form-input',
      'snapshot-derived field coordinates focus the target before typed text is read back',
    ),
    macos: macos.live(
      'provider:macos-desktop',
      'the provider scenario sends the focus to the scripted runner as a tap at the requested point',
    ),
    tvos: tvos.gap('No tvOS-specific focus command evidence exists yet'),
    web: web.contract(
      'packages/platform-web/src/interactor.test.ts',
      'web interactor delegates first-slice operations to the scoped provider',
      'web focus delegates to the scoped provider click primitive',
    ),
    // Promoted from command-contract to live by #1925: the desktop replay now runs a coordinate
    // focus on real Linux hardware, so the migrated `focusPoint` path has live changed-path
    // evidence rather than only the provider scenario at LINUX_PROVIDER_EVIDENCE.
    linux: linux.replayLive('the Linux desktop replay focuses a coordinate on real hardware'),
  },
  [C.screenshot]: {
    androidEmulator: androidEmulator.live(
      'smoke:capture-close',
      'captured fixture file has a valid PNG signature',
    ),
    iosSimulator: iosSimulator.live(
      'smoke:capture-close',
      'captured file has a valid PNG signature',
    ),
    macos: macos.live(
      'replay:system-settings',
      'the System Settings replay writes a macOS screenshot artifact',
    ),
    tvos: tvos.gap('No tvOS-specific screenshot command evidence exists yet'),
    web: web.live('screenshot creates a valid 640x480 PNG artifact'),
    linux: linux.replayLive('the existing Linux replay creates a screenshot artifact'),
  },
  [C.viewport]: {
    androidEmulator: androidEmulator.contract(
      ANDROID_VIEWPORT_RUNTIME_CONTRACT_EVIDENCE,
      'Android viewport fails closed through its unavailable exact-owner runtime fact',
    ),
    iosSimulator: iosSimulator.contract(
      'packages/daemon/src/execution/__tests__/viewport-runtime.test.ts',
      'rejects an unavailable exact-owner fact before binding',
      'iOS viewport fails closed through its unavailable exact-owner runtime fact',
    ),
    macos: macos.contract(
      'packages/platform-apple/src/runtime.test.ts',
      'classifies the %s leaf explicitly',
      'Apple runtime facts reject viewport resizing on the macOS host',
    ),
    tvos: tvos.gap('No tvOS-specific viewport command evidence exists yet'),
    web: web.live('viewport resizes the browser and the PNG reports 640x480 dimensions'),
    linux: linux.contract(
      LINUX_RUNTIME_EVIDENCE.path,
      LINUX_RUNTIME_EVIDENCE.test,
      'Linux runtime facts explicitly report viewport changes unavailable',
    ),
  },
  [C.appSwitcher]: {
    androidEmulator: androidEmulator.live(
      'smoke:automation-system',
      'Recents pixels differ from Home and the fixture restores through Android app state',
    ),
    iosSimulator: iosSimulator.live(
      'full:lifecycle-system',
      'app switcher covers fixture controls and differs from Home before restoration',
    ),
    macos: macos.contract(
      APPLE_NAVIGATION_FACTS_EVIDENCE.path,
      APPLE_NAVIGATION_FACTS_EVIDENCE.test,
      'the exact-owner runtime fact rejects app-switcher navigation on the macOS host leaf',
    ),
    tvos: tvos.gap('No tvOS-specific app-switcher command evidence exists yet'),
    web: web.contract(
      WEB_SYSTEM_SURFACE_DENIAL_EVIDENCE.path,
      WEB_SYSTEM_SURFACE_DENIAL_EVIDENCE.test,
      'the exact-owner runtime fact rejects native app-switcher navigation on the web target',
    ),
    linux: linux.contract(
      LINUX_RUNTIME_EVIDENCE.path,
      LINUX_RUNTIME_EVIDENCE.test,
      'the exact-owner runtime fact rejects native app-switcher navigation on Linux',
    ),
  },
  [C.actionButton]: {
    androidEmulator: androidEmulator.contract(
      ANDROID_ACTION_BUTTON_RUNTIME_CONTRACT_EVIDENCE,
      'the Android runtime fact refuses an iPhone Action Button press on every kind',
    ),
    iosSimulator: iosSimulator.contract(
      APPLE_ACTION_BUTTON_FACT_EVIDENCE.path,
      APPLE_ACTION_BUTTON_FACT_EVIDENCE.test,
      'the iOS simulator leaf advertises the Action Button press and binds it',
    ),
    macos: macos.contract(
      APPLE_ACTION_BUTTON_FACT_EVIDENCE.path,
      APPLE_ACTION_BUTTON_FACT_EVIDENCE.test,
      'the exact-owner runtime fact refuses action-button on the macOS host leaf',
    ),
    tvos: tvos.contract(
      APPLE_ACTION_BUTTON_FACT_EVIDENCE.path,
      APPLE_ACTION_BUTTON_FACT_EVIDENCE.test,
      'the exact-owner runtime fact refuses action-button on the tvOS leaf, whose remote has no such control',
    ),
    web: web.contract(
      WEB_SYSTEM_SURFACE_DENIAL_EVIDENCE.path,
      WEB_SYSTEM_SURFACE_DENIAL_EVIDENCE.test,
      'the exact-owner runtime fact refuses an Action Button press on the web target',
    ),
    linux: linux.contract(
      LINUX_RUNTIME_EVIDENCE.path,
      LINUX_RUNTIME_EVIDENCE.test,
      'the exact-owner runtime fact refuses an Action Button press on the Linux desktop',
    ),
  },
  [C.shake]: {
    androidEmulator: androidEmulator.contract(
      ANDROID_SHAKE_RUNTIME_CONTRACT_EVIDENCE,
      'the Android emulator advertises the console accelerometer shake and binds it; a physical device is refused by the fact',
    ),
    iosSimulator: iosSimulator.contract(
      APPLE_SHAKE_FACT_EVIDENCE.path,
      APPLE_SHAKE_FACT_EVIDENCE.test,
      'the iOS simulator leaf advertises the simctl shake notification and binds it',
    ),
    macos: macos.contract(
      APPLE_SHAKE_FACT_EVIDENCE.path,
      APPLE_SHAKE_FACT_EVIDENCE.test,
      'the exact-owner runtime fact refuses shake on the macOS host leaf',
    ),
    tvos: tvos.contract(
      APPLE_SHAKE_FACT_EVIDENCE.path,
      APPLE_SHAKE_FACT_EVIDENCE.test,
      'the exact-owner runtime fact refuses shake on the tvOS leaf, which has no shake motion event',
    ),
    web: web.contract(
      WEB_SYSTEM_SURFACE_DENIAL_EVIDENCE.path,
      WEB_SYSTEM_SURFACE_DENIAL_EVIDENCE.test,
      'the exact-owner runtime fact refuses shake on the web target',
    ),
    linux: linux.contract(
      LINUX_RUNTIME_EVIDENCE.path,
      LINUX_RUNTIME_EVIDENCE.test,
      'the exact-owner runtime fact refuses shake on the Linux desktop',
    ),
  },
  [C.hardwareButton]: {
    androidEmulator: androidEmulator.contract(
      ANDROID_HARDWARE_BUTTON_RUNTIME_CONTRACT_EVIDENCE,
      'Android admits the hardware-button facts for every named key on phones and tablets through the keyevent path and refuses a TV target with a pointer to tv-remote',
    ),
    iosSimulator: iosSimulator.contract(
      APPLE_HARDWARE_BUTTON_FACT_EVIDENCE.path,
      APPLE_HARDWARE_BUTTON_FACT_EVIDENCE.test,
      'the exact-owner runtime fact refuses hardware-button volume on the simulator leaf (XCUIDevice exposes no volume press there) and power and the extended keys on every leaf',
    ),
    macos: macos.contract(
      APPLE_HARDWARE_BUTTON_FACT_EVIDENCE.path,
      APPLE_HARDWARE_BUTTON_FACT_EVIDENCE.test,
      'the exact-owner runtime fact refuses hardware-button on the macOS host leaf',
    ),
    tvos: tvos.contract(
      APPLE_HARDWARE_BUTTON_FACT_EVIDENCE.path,
      APPLE_HARDWARE_BUTTON_FACT_EVIDENCE.test,
      'the exact-owner runtime fact refuses hardware-button on the tvOS leaf, whose remote has its own command family',
    ),
    web: web.contract(
      WEB_SYSTEM_SURFACE_DENIAL_EVIDENCE.path,
      WEB_SYSTEM_SURFACE_DENIAL_EVIDENCE.test,
      'the exact-owner runtime fact refuses a hardware-button press on the web target',
    ),
    linux: linux.contract(
      LINUX_RUNTIME_EVIDENCE.path,
      LINUX_RUNTIME_EVIDENCE.test,
      'the exact-owner runtime fact refuses a hardware-button press on every Linux leaf',
    ),
  },
  [C.lockScreen]: {
    androidEmulator: androidEmulator.contract(
      ANDROID_LOCK_SCREEN_CONTRACT_EVIDENCE,
      'the Android emulator locks with KEYCODE_SLEEP, unlocks with KEYCODE_WAKEUP and wm dismiss-keyguard, and refuses a PIN lock before sending anything',
    ),
    iosSimulator: iosSimulator.contract(
      'test/integration/provider-scenarios/ios-lock-screen.test.ts',
      'Provider-backed integration iOS lock-screen sends lockScreen and unlockScreen to the runner and reads status on the host, without activating the app',
      'the iOS simulator leaf sends the lock and unlock runner commands and reads status with notifyutil on the host, without activating the session app',
    ),
    macos: macos.contract(
      APPLE_LOCK_SCREEN_FACT_EVIDENCE.path,
      APPLE_LOCK_SCREEN_FACT_EVIDENCE.test,
      'the exact-owner runtime fact refuses lock-screen on the macOS host leaf',
    ),
    tvos: tvos.contract(
      APPLE_LOCK_SCREEN_FACT_EVIDENCE.path,
      APPLE_LOCK_SCREEN_FACT_EVIDENCE.test,
      'the exact-owner runtime fact refuses lock-screen on the tvOS leaf',
    ),
    web: web.contract(
      WEB_SYSTEM_SURFACE_DENIAL_EVIDENCE.path,
      WEB_SYSTEM_SURFACE_DENIAL_EVIDENCE.test,
      'the exact-owner runtime fact refuses lock-screen on the web target',
    ),
    linux: linux.contract(
      LINUX_RUNTIME_EVIDENCE.path,
      LINUX_RUNTIME_EVIDENCE.test,
      'the exact-owner runtime fact refuses lock-screen on the Linux desktop',
    ),
  },
  [C.fold]: {
    androidEmulator: androidEmulator.contract(
      ANDROID_FOLD_RUNTIME_CONTRACT_EVIDENCE,
      'the Android emulator advertises the hinge pose and binds it; a phone profile is refused by the operation itself, a physical device by the fact',
    ),
    iosSimulator: iosSimulator.contract(
      'packages/platform-apple/src/runtime.test.ts',
      'classifies the fold fact for the %s leaf',
      'the iOS simulator leaf advertises the hinge pose and binds it; a single-panel simulator is refused by the operation itself',
    ),
    macos: macos.contract(
      'packages/platform-apple/src/runtime.test.ts',
      'classifies the fold fact for the %s leaf',
      'the exact-owner runtime fact refuses fold on the macOS host leaf, which is not a simulator',
    ),
    tvos: tvos.contract(
      'packages/platform-apple/src/runtime.test.ts',
      'classifies the fold fact for the %s leaf',
      'the exact-owner runtime fact refuses fold on the tvOS leaf, which has no hinge',
    ),
    web: web.contract(
      'packages/platform-web/src/runtime.test.ts',
      'clipboard, the app switcher, app events, settings and alerts carry no web bucket',
      'the exact-owner runtime fact refuses a hinge pose on the web target',
    ),
    linux: linux.contract(
      LINUX_RUNTIME_EVIDENCE.path,
      LINUX_RUNTIME_EVIDENCE.test,
      'the exact-owner runtime fact refuses a hinge pose on the Linux desktop',
    ),
  },
  [C.media]: {
    androidEmulator: androidEmulator.contract(
      ANDROID_MEDIA_CONTRACT_EVIDENCE,
      'the photo is pushed under a free name, scanned and confirmed with a width and a height',
    ),
    iosSimulator: iosSimulator.contract(
      'test/integration/provider-scenarios/ios-media.test.ts',
      'Provider-backed integration iOS media add sends the photo through simctl',
      'simctl addmedia receives a copy of the photo with an extension that matches its content',
    ),
    macos: macos.contract(
      APPLE_MEDIA_FACT_EVIDENCE.path,
      APPLE_MEDIA_FACT_EVIDENCE.test,
      'the exact-owner runtime fact refuses media on the macOS host leaf',
    ),
    tvos: tvos.contract(
      APPLE_MEDIA_FACT_EVIDENCE.path,
      APPLE_MEDIA_FACT_EVIDENCE.test,
      'the exact-owner runtime fact refuses media on the tvOS leaf',
    ),
    web: web.contract(
      'packages/platform-web/src/runtime.test.ts',
      'push reports the runtime-owned unavailable readiness and push facts',
      'the web runtime fact refuses a photo for a device gallery',
    ),
    linux: linux.contract(
      LINUX_RUNTIME_EVIDENCE.path,
      LINUX_RUNTIME_EVIDENCE.test,
      'the exact-owner runtime fact refuses media on the Linux desktop',
    ),
  },
  [C.telephony]: {
    androidEmulator: androidEmulator.contract(
      ANDROID_TELEPHONY_RUNTIME_CONTRACT_EVIDENCE,
      'the Android emulator advertises the console telephony event and binds it; a physical device is refused by the fact',
    ),
    iosSimulator: iosSimulator.contract(
      'packages/platform-apple/src/runtime.test.ts',
      'refuses the telephony fact for the %s leaf',
      'the exact-owner runtime fact refuses a simulated call or SMS on the iOS simulator leaf',
    ),
    macos: macos.contract(
      'packages/platform-apple/src/runtime.test.ts',
      'refuses the telephony fact for the %s leaf',
      'the exact-owner runtime fact refuses a simulated call or SMS on the macOS host leaf',
    ),
    tvos: tvos.contract(
      'packages/platform-apple/src/runtime.test.ts',
      'refuses the telephony fact for the %s leaf',
      'the exact-owner runtime fact refuses a simulated call or SMS on the tvOS leaf',
    ),
    web: web.contract(
      'packages/platform-web/src/runtime.test.ts',
      'clipboard, the app switcher, app events, settings and alerts carry no web bucket',
      'the exact-owner runtime fact refuses a simulated call or SMS on the web target',
    ),
    linux: linux.contract(
      LINUX_RUNTIME_EVIDENCE.path,
      LINUX_RUNTIME_EVIDENCE.test,
      'the exact-owner runtime fact refuses a simulated call or SMS on the Linux desktop',
    ),
  },
  [C.pull]: {
    androidEmulator: androidEmulator.contract(
      ANDROID_PULL_CONTRACT_EVIDENCE,
      'Android deployment facts refuse iOS App Group container pulls',
    ),
    iosSimulator: iosSimulator.contract(
      'test/integration/provider-scenarios/ios-lifecycle.test.ts',
      'Provider-backed integration iOS Settings flow uses scripted simctl and runner providers',
      'provider scenario verifies daemon-routed iOS simulator App Group file pull via simctl container lookup',
    ),
    macos: macos.contract(
      'packages/platform-apple/src/deployment/runtime.test.ts',
      'classifies deployment facts for the %s denominator cell',
      'Apple deployment facts close App Group pulls on the macOS host',
    ),
    tvos: tvos.contract(
      'packages/platform-apple/src/deployment/runtime.test.ts',
      'classifies deployment facts for the %s denominator cell',
      'shared Apple deployment facts admit App Group file pulls for tvOS simulators',
    ),
    web: web.contract(
      'packages/platform-web/src/runtime.test.ts',
      'push reports the runtime-owned unavailable readiness and push facts',
      'the web runtime fact rejects iOS App Group container pulls',
    ),
    linux: linux.accepted(
      'No Linux-specific App Group pull evidence exists',
      'The Linux runtime declares App Group container pull unavailable (unsupported-platform-leaf): Linux has no iOS App Group container, so the command refuses at admission.',
    ),
  },
  [C.installFromSource]: {
    androidEmulator: androidEmulator.contract(
      ANDROID_INSTALL_SOURCE_CONTRACT_EVIDENCE,
      'Android install-source resolves an installable artifact with typed identity',
    ),
    iosSimulator: iosSimulator.contract(
      'packages/platform-apple/src/deployment/runtime.test.ts',
      'exposes only fact-admitted Apple deployment operations',
      'fact-admitted local .app materialization, simulator install dispatch, and typed identity',
    ),
    macos: macos.contract(
      'packages/platform-apple/src/deployment/runtime.test.ts',
      'classifies deployment facts for the %s denominator cell',
      'Apple deployment facts close source installation on the macOS host',
    ),
    tvos: tvos.contract(
      'packages/platform-apple/src/deployment/runtime.test.ts',
      'classifies deployment facts for the %s denominator cell',
      'shared Apple deployment operations expose source materialization for admitted tvOS deployment',
    ),
    web: web.contract(
      'packages/platform-web/src/runtime.test.ts',
      'install-from-source reports the runtime-owned unavailable materialize and deploy facts',
      'the web runtime fact rejects source-based app installation',
    ),
    linux: linux.accepted(
      'No Linux-specific source-install command evidence exists',
      'Source installation runs through the app-deployment family the Linux runtime declares unavailable (unsupported-platform-leaf): the desktop has no materialized-app install route to source from, so the command refuses at admission and no lane will observe a Linux source install.',
    ),
  },
} satisfies Record<PublicCommand, CommandCoverageDeclaration>;

/**
 * The per-platform view: one platform's column of the declaration table, in catalog order.
 * Built at load time so no projected record is committed and none can drift from the table.
 */
export function projectCoverage<Platform extends CoveragePlatform>(
  platform: Platform,
): Record<PublicCommand, CommandCoverageDeclaration[Platform]> {
  return Object.fromEntries(
    Object.entries(COMMAND_COVERAGE_DECLARATIONS).map(([command, declaration]) => [
      command,
      declaration[platform],
    ]),
  ) as Record<PublicCommand, CommandCoverageDeclaration[Platform]>;
}
