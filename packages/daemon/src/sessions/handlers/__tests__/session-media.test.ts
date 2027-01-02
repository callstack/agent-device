import fs from 'node:fs';
import path from 'node:path';
import {
  bindTestCommandHost,
  createTestHostEnvironment,
  mkdtempForTestSync,
} from '@agent-device/test-kit';
import { expect, test, vi } from 'vitest';
import { daemonPlatformServicesFixture } from '../../../__tests__/support/platform-services-fixture.ts';
import { makeSessionStore } from '../../../__tests__/support/store-factory.ts';
import {
  handleSessionCommands,
  mockAddMediaRuntime,
  mockBindDeviceRuntime,
  mockEnsureReadyRuntime,
  mockInspectDeviceRuntimeFacts,
} from '../../../__tests__/support/handlers/session-command-harness.ts';
import { fakeCreateCommandSurface } from '../../../__tests__/support/command-surface-fake.ts';
import type { DaemonRequest } from '../../../core/daemon-request.ts';
import { activateCompleteRefFrame, refFrameState } from '../../../core/ref-frame.ts';
import type { SessionState } from '../../../core/session-state.ts';
import { trackUploadedArtifact } from '../../../resources/artifact-tracking.ts';

bindTestCommandHost();

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xda, 0xff, 0xd9]);

const invoke = async (): Promise<never> => {
  throw new Error('media tests must stay on the runtime route');
};

function photoDirectory(files: Record<string, Buffer | string>): string {
  const directory = mkdtempForTestSync('agent-device-session-media-');
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(directory, name), content);
  }
  return directory;
}

function activeSession(device: Partial<SessionState['device']> = {}): SessionState {
  const snapshot = { createdAt: Date.now(), nodes: [] };
  const session: SessionState = {
    name: 'default',
    createdAt: Date.now(),
    actions: [],
    device: {
      platform: 'android',
      id: 'emulator-5554',
      name: 'Pixel',
      kind: 'emulator',
      booted: true,
      ...device,
    },
    snapshot,
    snapshotScopeSource: snapshot,
  };
  activateCompleteRefFrame(session);
  return session;
}

async function dispatchMedia(
  positionals: string[],
  options: { session?: SessionState; meta?: DaemonRequest['meta'] } = {},
) {
  const sessionStore = makeSessionStore('agent-device-session-media-store-');
  if (options.session) sessionStore.publish('default', options.session);
  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture({
      appleSessionObservation: {
        observeRunnerSession: async (deviceId) => ({ alive: true, sessionId: `${deviceId}:1` }),
        resolveSoleForegroundApp: async () => undefined,
      },
    }),
    req: {
      token: 't',
      session: 'default',
      command: 'media',
      positionals,
      flags: {},
      meta: options.meta,
    },
    sessionName: 'default',
    logPath: '/tmp/daemon.log',
    sessionStore,
    invoke,
  });
  return { response, session: sessionStore.lookup('default')?.session };
}

test('media add sends the photo through one admitted binding and records the typed path', async () => {
  const cwd = photoDirectory({ 'receipt.jpg': JPEG });
  mockAddMediaRuntime.mockResolvedValueOnce({ fileName: 'receipt-1a2b3c4d.jpg' });
  const session = activeSession();

  const result = await dispatchMedia(['add', './receipt.jpg'], { session, meta: { cwd } });

  expect(result.response).toEqual({
    ok: true,
    data: {
      action: 'add',
      platform: 'android',
      fileName: 'receipt-1a2b3c4d.jpg',
      message: 'Added photo to the gallery: receipt-1a2b3c4d.jpg',
    },
  });
  expect(mockAddMediaRuntime).toHaveBeenCalledExactlyOnceWith({
    path: path.join(cwd, 'receipt.jpg'),
    name: 'receipt',
    kind: 'photo',
    extension: 'jpg',
  });
  expect(mockBindDeviceRuntime).toHaveBeenCalledOnce();
  expect(mockBindDeviceRuntime.mock.calls[0]?.[1]).toMatchObject({
    required: ['ensureReady', 'addMedia'],
  });
  expect(mockEnsureReadyRuntime).toHaveBeenCalledOnce();
  expect(refFrameState(session)).toBe('expired');
  expect(result.session?.actions.at(-1)).toMatchObject({
    command: 'media',
    positionals: ['add', './receipt.jpg'],
  });
});

test('media add names a video in its message', async () => {
  const cwd = photoDirectory({ 'clip.mp4': Buffer.from('\0\0\0\u0014ftypmp42', 'latin1') });
  mockAddMediaRuntime.mockResolvedValueOnce({ fileName: 'clip.mp4' });

  const { response } = await dispatchMedia(['add', 'clip.mp4'], {
    session: activeSession(),
    meta: { cwd },
  });

  expect(response).toMatchObject({
    ok: true,
    data: { fileName: 'clip.mp4', message: 'Added video to the gallery: clip.mp4' },
  });
});

test.each([
  ['a missing file', 'missing.jpg', 'File not found'],
  ['a text file named .jpg', 'broken.jpg', 'Not a JPEG, PNG, MP4 or MOV file'],
])('media add refuses %s before it reads the device', async (_label, file, message) => {
  const cwd = photoDirectory({ 'broken.jpg': 'hello' });
  const session = activeSession();

  await expect(dispatchMedia(['add', file], { session, meta: { cwd } })).rejects.toMatchObject({
    code: 'INVALID_ARGS',
    message: expect.stringContaining(message),
  });

  expect(mockInspectDeviceRuntimeFacts).not.toHaveBeenCalled();
  expect(mockBindDeviceRuntime).not.toHaveBeenCalled();
  expect(refFrameState(session)).toBe('active');
});

test.each([[[]], [['add']], [['add', '  ']], [['remove', 'receipt.jpg']]])(
  'media refuses the arguments %j',
  async (positionals) => {
    const { response } = await dispatchMedia(positionals, { session: activeSession() });
    expect(response).toMatchObject({
      ok: false,
      error: { code: 'INVALID_ARGS', message: 'media requires: media add <path>' },
    });
  },
);

test('media add requires a session or a device selector', async () => {
  const { response } = await dispatchMedia(['add', 'receipt.jpg']);
  expect(response).toMatchObject({
    ok: false,
    error: { code: 'INVALID_ARGS', message: expect.stringMatching(/active session/) },
  });
});

test.each([
  ['a physical iPhone', { platform: 'apple', appleOs: 'ios', kind: 'device' }],
  [
    'an Apple TV simulator',
    { platform: 'apple', appleOs: 'tvos', kind: 'simulator', target: 'tv' },
  ],
  ['an Android TV', { target: 'tv' }],
] as const)('media add refuses %s before it binds', async (_label, device) => {
  const cwd = photoDirectory({ 'receipt.jpg': JPEG });
  const session = activeSession(device);

  const { response } = await dispatchMedia(['add', 'receipt.jpg'], { session, meta: { cwd } });

  expect(response).toMatchObject({ ok: false, error: { code: 'UNSUPPORTED_OPERATION' } });
  expect(mockBindDeviceRuntime).not.toHaveBeenCalled();
  expect(refFrameState(session)).toBe('active');
});

test('media add expires the references when the device operation fails', async () => {
  const cwd = photoDirectory({ 'receipt.jpg': JPEG });
  const session = activeSession();
  mockAddMediaRuntime.mockRejectedValueOnce(new Error('push failed'));

  await expect(dispatchMedia(['add', 'receipt.jpg'], { session, meta: { cwd } })).rejects.toThrow(
    'push failed',
  );

  expect(refFrameState(session)).toBe('expired');
  expect(session.actions).toEqual([]);
});

test.each([
  ['a photo', JPEG, true],
  ['a text file', Buffer.from('hello'), false],
])('media add reads the upload of %s and removes it', async (_label, content, accepted) => {
  const tempDir = photoDirectory({ 'receipt.jpg': content });
  const uploadedArtifactId = trackUploadedArtifact({
    artifactPath: path.join(tempDir, 'receipt.jpg'),
    tempDir,
  });
  mockAddMediaRuntime.mockResolvedValueOnce({ fileName: 'receipt.jpg' });

  const dispatched = dispatchMedia(['add', '/client/receipt.jpg'], {
    session: activeSession(),
    meta: { uploadedArtifactId },
  });

  if (accepted) {
    expect((await dispatched).response).toMatchObject({ ok: true });
    expect(mockAddMediaRuntime).toHaveBeenCalledWith(
      expect.objectContaining({ path: path.join(tempDir, 'receipt.jpg') }),
    );
  } else {
    await expect(dispatched).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  }
  await vi.waitFor(() => expect(fs.existsSync(tempDir)).toBe(false));
});
