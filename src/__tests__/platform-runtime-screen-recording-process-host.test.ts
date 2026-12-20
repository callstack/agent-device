import assert from 'node:assert/strict';
import { afterEach, test } from 'vitest';
import { bindDaemonIdentityObserver } from '@agent-device/host-kit/process';
import { resolveManagedProcessTree } from '../platform-runtime-screen-recording-process-host.ts';

// The recording ownership tree reads the host process table through the identity hook: on a
// Darwin host with the plugin's reader registered, descendants come from its one bounded native
// listing and its batch answers, and the process table never runs.
const HOST_PLATFORM = Object.getOwnPropertyDescriptor(process, 'platform')!;
const ROOT = 4_242_424;
const CHILD = 4_242_425;

afterEach(async () => {
  await bindDaemonIdentityObserver(undefined);
  Object.defineProperty(process, 'platform', HOST_PLATFORM);
});

test('recording descendants answer from the installed identity plugin', async () => {
  Object.defineProperty(process, 'platform', { ...HOST_PLATFORM, value: 'darwin' });
  await bindDaemonIdentityObserver({
    observe: (pid) => ({
      status: 'found',
      errno: '',
      state: 'S',
      birth: '1797717675:293870',
      command: `/observed/ffmpeg-${pid}`,
      commandOutcome: 'read',
      commandErrno: '',
    }),
    list: () => [
      { pid: ROOT, ppid: 1 },
      { pid: CHILD, ppid: ROOT },
      // A pid outside the tree stays out of the descendant set.
      { pid: 4_242_426, ppid: 1 },
    ],
  });

  const tree = await resolveManagedProcessTree(
    Object.freeze({ pid: ROOT, startTime: 'macos:1797717675:293870', command: '/usr/bin/ffmpeg' }),
  );

  // The ps fallback would find no children of a pid the host never ran: the child marker can
  // only come from the reader's listing and its batch answer.
  assert.deepEqual(tree, [
    { pid: ROOT, startTime: 'macos:1797717675:293870', command: '/usr/bin/ffmpeg' },
    {
      pid: CHILD,
      startTime: 'macos:1797717675:293870',
      command: '/observed/ffmpeg-4242425',
    },
  ]);
});
