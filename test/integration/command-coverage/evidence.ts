import { PUBLIC_COMMANDS } from '@agent-device/command-registry/catalog';
import {
  defineAndroidContractEvidence,
  type AndroidContractEvidence,
} from '../android-emulator-e2e/contract-evidence.ts';

/** A named test in this repository: the file that owns it and the test's own name. */
export type RepositoryEvidence = {
  path: string;
  test: string;
};

const C = PUBLIC_COMMANDS;

// The tracking issues that own the `known-gap` rows each platform still carries. An
// accepted-gap row states a `reason` instead of citing one of these.
export const MACOS_COVERAGE_GAP_ISSUE = 1916;
export const TVOS_COVERAGE_GAP_ISSUE = 1914;

// Android contract evidence. Each owner is the repository path of the test file that carries the
// test name literally, so the coverage gate can read the claim back from that file.
export const ANDROID_LIFECYCLE_CONTRACT_EVIDENCE: AndroidContractEvidence =
  defineAndroidContractEvidence(
    'test/integration/provider-scenarios/android-lifecycle.test.ts',
    [C.boot, C.clipboard, C.network, C.reactNative, C.reinstall, C.shutdown, C.triggerAppEvent],
    'Provider-backed integration Android Settings flow uses scripted ADB provider',
  );
export const ANDROID_VOICEOVER_CONTRACT_EVIDENCE = defineAndroidContractEvidence(
  'packages/platform-android/src/runtime.test.ts',
  [C.voiceover],
  'Android does not expose the Apple VoiceOver service',
);
export const ANDROID_AUDIT_CONTRACT_EVIDENCE: AndroidContractEvidence =
  defineAndroidContractEvidence(
    'test/integration/provider-scenarios/android-audit.test.ts',
    [C.audit],
    'Provider-backed integration Android audit converts captured pixels to dp before judging target size',
  );
export const ANDROID_INSTALL_SOURCE_CONTRACT_EVIDENCE: AndroidContractEvidence =
  defineAndroidContractEvidence(
    'src/__tests__/install-source.test.ts',
    [C.installFromSource],
    'prepareAndroidInstallArtifact resolves package identity for direct APK URL sources',
  );
export const ANDROID_APPLICATION_LIFECYCLE_CONTRACT_EVIDENCE: AndroidContractEvidence =
  defineAndroidContractEvidence(
    'packages/platform-android/src/runtime.test.ts',
    [C.prepare],
    'classifies the Android %s lifecycle denominator against the legacy dispatch cell',
  );
export const ANDROID_INPUT_RUNTIME_CONTRACT_EVIDENCE: AndroidContractEvidence =
  defineAndroidContractEvidence(
    'packages/platform-android/src/runtime.test.ts',
    [C.hover, C.mic],
    'classifies the Android %s runtime denominator',
  );
export const ANDROID_TV_REMOTE_RUNTIME_CONTRACT_EVIDENCE: AndroidContractEvidence =
  defineAndroidContractEvidence(
    'packages/platform-android/src/runtime.test.ts',
    [C.tvRemote],
    'classifies Android %s back/home/orientation/keyboard facts through the shared touch gate',
  );
export const ANDROID_ACTION_BUTTON_RUNTIME_CONTRACT_EVIDENCE: AndroidContractEvidence =
  defineAndroidContractEvidence(
    'packages/platform-android/src/runtime.test.ts',
    [C.actionButton],
    'Android refuses the action-button fact on every kind',
  );
export const ANDROID_SHAKE_RUNTIME_CONTRACT_EVIDENCE: AndroidContractEvidence =
  defineAndroidContractEvidence(
    'packages/platform-android/src/runtime.test.ts',
    [C.shake],
    'Android admits the shake fact on emulators and refuses every other kind',
  );
export const ANDROID_LOCK_SCREEN_CONTRACT_EVIDENCE: AndroidContractEvidence =
  defineAndroidContractEvidence(
    'test/integration/provider-scenarios/android-lock-screen.test.ts',
    [C.lockScreen],
    'Provider-backed integration Android lock-screen locks and unlocks a swipe keyguard and records both commands',
  );
export const ANDROID_FOLD_RUNTIME_CONTRACT_EVIDENCE: AndroidContractEvidence =
  defineAndroidContractEvidence(
    'packages/platform-android/src/runtime.test.ts',
    [C.fold],
    'Android admits the fold fact on emulators and refuses every other kind',
  );
export const ANDROID_HARDWARE_BUTTON_RUNTIME_CONTRACT_EVIDENCE: AndroidContractEvidence =
  defineAndroidContractEvidence(
    'packages/platform-android/src/runtime.test.ts',
    [C.hardwareButton],
    'Android admits the hardware-button facts on phones and tablets and refuses a TV target',
  );
export const ANDROID_UNINSTALL_CONTRACT_EVIDENCE: AndroidContractEvidence =
  defineAndroidContractEvidence(
    'test/integration/provider-scenarios/android-uninstall.test.ts',
    [C.uninstall],
    'Provider-backed integration Android uninstall removes an installed package and no-ops on a missing one',
  );
export const ANDROID_PULL_CONTRACT_EVIDENCE: AndroidContractEvidence =
  defineAndroidContractEvidence(
    'packages/platform-android/src/deployment/runtime.test.ts',
    [C.pull],
    'classifies Android deployment facts for the %s denominator cell',
  );
export const ANDROID_TELEPHONY_RUNTIME_CONTRACT_EVIDENCE: AndroidContractEvidence =
  defineAndroidContractEvidence(
    'packages/platform-android/src/runtime.test.ts',
    [C.telephony],
    'Android admits the telephony fact on emulators and refuses every other kind',
  );
export const ANDROID_MEDIA_CONTRACT_EVIDENCE: AndroidContractEvidence =
  defineAndroidContractEvidence(
    'test/integration/provider-scenarios/android-media.test.ts',
    [C.media],
    'Provider-backed integration Android media add pushes, scans and confirms the photo and records the command',
  );
export const ANDROID_VIEWPORT_RUNTIME_CONTRACT_EVIDENCE: AndroidContractEvidence =
  defineAndroidContractEvidence(
    'packages/daemon/src/execution/__tests__/viewport-runtime.test.ts',
    [C.viewport],
    'rejects an unavailable exact-owner fact before binding',
  );
export const ANDROID_AUDIO_CONTRACT_EVIDENCE: AndroidContractEvidence =
  defineAndroidContractEvidence(
    'packages/daemon/src/sessions/session-observability/internal/__tests__/session-audio.test.ts',
    [C.audio],
    'audio probe starts host helper for Android emulator audio',
  );

export const TVOS_REMOTE_TEST_NAME =
  'Provider-backed integration tvOS remote flow maps navigation commands to runner remote presses';
export const TVOS_REMOTE_EVIDENCE: RepositoryEvidence = {
  path: 'test/integration/provider-scenarios/tvos-remote.test.ts',
  test: TVOS_REMOTE_TEST_NAME,
};
export const TVOS_AUDIO_EVIDENCE: RepositoryEvidence = {
  path: 'packages/platform-apple/src/runtime.test.ts',
  test: 'tvOS audio capture availability follows the exact host-owned runtime fact',
};
/** The Apple owner's one navigation-fact classification, cited by every leaf it refuses. */
export const APPLE_NAVIGATION_FACTS_EVIDENCE: RepositoryEvidence = {
  path: 'packages/platform-apple/src/runtime.test.ts',
  test: 'classifies back/home/app-switcher/orientation/tv-remote/keyboard facts for the %s leaf',
};
export const APPLE_ACTION_BUTTON_FACT_EVIDENCE: RepositoryEvidence = {
  path: 'packages/platform-apple/src/runtime.test.ts',
  test: 'classifies the action-button fact for the %s leaf',
};
export const APPLE_SHAKE_FACT_EVIDENCE: RepositoryEvidence = {
  path: 'packages/platform-apple/src/navigation/shake.test.ts',
  test: 'classifies the shake fact for the %s leaf',
};
export const APPLE_MEDIA_FACT_EVIDENCE: RepositoryEvidence = {
  path: 'packages/platform-apple/src/deployment/runtime-add-media.test.ts',
  test: 'classifies the media fact for the %s leaf',
};
export const APPLE_LOCK_SCREEN_FACT_EVIDENCE: RepositoryEvidence = {
  path: 'packages/platform-apple/src/runtime.test.ts',
  test: 'classifies the lock-screen facts for the %s leaf',
};
export const APPLE_HARDWARE_BUTTON_FACT_EVIDENCE: RepositoryEvidence = {
  path: 'packages/platform-apple/src/runtime.test.ts',
  test: 'classifies the hardware-button volume facts for the %s leaf',
};
export const APPLE_HOVER_DENIAL_EVIDENCE: RepositoryEvidence = {
  path: 'packages/platform-apple/src/runtime.test.ts',
  test: 'hover has no Apple interactor route on macOS, iOS, or tvOS; the touch family reports its typed denial',
};

/** The web owner's one denial of the system-surface leaves, cited by every command it refuses. */
export const WEB_SYSTEM_SURFACE_DENIAL_EVIDENCE: RepositoryEvidence = {
  path: 'packages/platform-web/src/runtime.test.ts',
  test: 'clipboard, the app switcher, app events, settings and alerts carry no web bucket',
};

export const WEB_SMOKE_TEST_NAME = 'live web platform e2e smoke';
export const WEB_SMOKE_EVIDENCE: RepositoryEvidence = {
  path: 'test/integration/smoke-web-platform.test.ts',
  test: WEB_SMOKE_TEST_NAME,
};

export const LINUX_REPLAY_EVIDENCE: RepositoryEvidence = {
  path: 'test/integration/replays/linux/01-desktop-smoke.ad',
  test: '# Smoke test for Linux desktop automation on CI.',
};
export const LINUX_COMMAND_EVIDENCE: RepositoryEvidence = {
  path: 'test/integration/linux-e2e/live-runner.ts',
  test: 'runLinuxCommandEvidence',
};
export const LINUX_PROVIDER_EVIDENCE: RepositoryEvidence = {
  path: 'test/integration/provider-scenarios/linux-desktop.test.ts',
  test: 'Provider-backed integration Linux desktop flow drives the desktop tools through its host',
};
export const LINUX_RUNTIME_EVIDENCE: RepositoryEvidence = {
  path: 'packages/platform-linux/src/runtime.test.ts',
  test: 'classifies the Linux $name lifecycle denominator against the legacy dispatch cell',
};
export const LINUX_HOVER_DENIAL_EVIDENCE: RepositoryEvidence = {
  path: 'packages/platform-linux/src/runtime.test.ts',
  test: 'hover has no Linux interactor route; the touch family reports its typed denial',
};
