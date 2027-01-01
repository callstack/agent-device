import { hostPlatform } from '@agent-device/host-kit/process';
import {
  resolveDeviceAppleOs,
  isIosFamily,
  isMacOs,
  type DeviceInfo,
} from '@agent-device/kernel/device';
import {
  unavailableFact,
  type RuntimeOperationFact,
  PLATFORM_RUNTIME_REASONS,
} from '@agent-device/contracts/platform-runtime';
import { isHostSystemAudioProbeDevice } from '@agent-device/contracts/audio-probe-support';

export function microphoneFact(device: DeviceInfo): RuntimeOperationFact {
  if (device.kind !== 'simulator' || resolveDeviceAppleOs(device) !== 'ios')
    return unavailableFact('unsupported-device-kind', 'Select a local iOS Simulator.');
  if (hostPlatform() !== 'darwin')
    return unavailableFact('unsupported-device-backend', 'Microphone injection requires macOS.');
  return { available: true };
}

/**
 * The apple cells of the retired `audio` bucket, stated exactly: the ScreenCaptureKit sampler
 * needs a darwin host and serves macOS sessions and iOS-family simulators. The legacy bucket's
 * `device: true` over-claimed — physical iOS devices were always refused by the support closure —
 * so the physical cell is a stated refusal here, not an inherited one.
 */
export function appleAudioProbeCaptureFact(device: DeviceInfo): RuntimeOperationFact {
  // The probe samples the whole Mac's audio, which an app device does not hold (ADR 0035).
  if (device.hostApp) {
    return Object.freeze({
      available: false,
      reason: PLATFORM_RUNTIME_REASONS.unsupportedDeviceScope.reason,
      hint: 'This session holds one app of the Mac. Use a --surface desktop session for audio probe.',
    });
  }
  if (isHostSystemAudioProbeDevice(device)) return Object.freeze({ available: true });
  if (isMacOs(device) || (isIosFamily(device) && device.kind === 'simulator')) {
    return Object.freeze({
      available: false,
      reason: PLATFORM_RUNTIME_REASONS.unsupportedDeviceBackend.reason,
      hint: 'audio probe capture requires a macOS host.',
    });
  }
  return Object.freeze({
    available: false,
    reason: PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
    hint: 'audio is supported for macOS sessions and iOS simulators on macOS hosts; physical iOS devices expose no host audio tap.',
  });
}
