import path from 'node:path';
import { localRuntimeOwner, type RuntimeOwnerRef } from '@agent-device/contracts/platform-runtime';
import type { ScreenRecordingLiveHandle } from '@agent-device/contracts/screen-recording-runtime';
import { createDurableResourceEnvelope } from '@agent-device/capture-kit';
import { webSessionDevice } from '@agent-device/kernel/device';
import { WEB_DESKTOP_DEVICE } from '@agent-device/test-kit';
import { screenRecordingResourceStore } from '@agent-device/capture-kit/screen-recording-resource-store';
import type { SessionStore } from '../../core/session-store.ts';
import type { SessionState } from '../../core/session-state.ts';

export function makeRecordingSession(params: {
  name: string;
  sessionStore: SessionStore;
  finish: ScreenRecordingLiveHandle['finish'];
  forceCleanup?: ScreenRecordingLiveHandle['forceCleanup'];
  owner?: RuntimeOwnerRef;
}): SessionState {
  const { name, sessionStore, finish } = params;
  const device = {
    platform: 'apple' as const,
    id: 'sim-udid-shutdown',
    name: 'iPhone 15',
    kind: 'simulator' as const,
    booted: true,
  };
  const outPath = path.join(sessionStore.resolveSessionDir(name), 'recording.mp4');
  const handle: ScreenRecordingLiveHandle = {
    inspect: () => ({
      backend: 'simctl recordVideo',
      outPath,
      startedAt: Date.now() - 5_000,
      scope: 'app',
      showTouches: false,
      recordOnlySession: false,
      gestureEvents: [],
    }),
    appendGestureEvents: () => {},
    appendMarker: () => {},
    setTouchReferenceFrame: () => {},
    setRunnerSessionId: () => {},
    invalidate: () => {},
    skipOverlay: () => {},
    finish,
    forceCleanup: params.forceCleanup ?? (async () => ({ status: 'cleaned' })),
    [Symbol.asyncDispose]: async () => {},
  };
  const envelope = createDurableResourceEnvelope({
    resourceKind: 'screen-recording',
    sessionId: name,
    device: { id: device.id, family: 'apple', appleOs: 'ios', kind: 'simulator' },
    owner: params.owner ?? localRuntimeOwner('apple'),
    fence: { token: `${name}-fence`, generation: 1 },
    lifecycle: 'open',
    descriptor: { version: 1, body: { recordingId: name } },
    metadata: { phase: 'active' },
  });
  screenRecordingResourceStore.write(
    screenRecordingResourceStore.resolvePath(sessionStore.resolveSessionDir(name)),
    envelope,
  );
  return {
    name,
    device,
    createdAt: Date.now(),
    actions: [],
    screenRecording: { handle, envelope },
  };
}

export function makeWebSession(name: string): SessionState {
  const device = webSessionDevice(WEB_DESKTOP_DEVICE, { name });
  return { name, device, createdAt: Date.now(), actions: [] };
}
