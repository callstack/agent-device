import fs from 'node:fs';
import { afterEach, expect, test, vi } from 'vitest';
import { readRemoteConnectionState } from '@agent-device/remote/remote-connection-state';
import { runCliCapture } from './cli-capture.ts';
import {
  cloudAttachmentPath,
  readCloudConnection,
} from '../cli/connection/cloud-connection-record.ts';
import {
  cloudEnv,
  connectArgs,
  hostedDevice,
  locationOf,
  proxyFrontDevice,
  stubCloudApi,
  withLeaseAllocation,
} from './cli-cloud-session.fixtures.ts';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('a proxy-front attachment allocates its lease at connect and open reuses that lease id', async () => {
  const env = cloudEnv();
  stubCloudApi(proxyFrontDevice);
  const front = withLeaseAllocation();
  const connected = await runCliCapture(connectArgs, { env, sendToDaemon: front });
  expect(connected.code, connected.stderr || connected.stdout).toBeNull();
  expect(connected.calls.map(({ command }) => command)).toEqual(['lease_allocate', 'settings']);
  const [allocate] = connected.calls;
  expect(connected.calls[1]?.meta?.leaseId).toBe(allocate?.meta?.leaseId);

  const opened = await runCliCapture(['open', 'com.apple.Preferences', '--json'], {
    env,
    sendToDaemon: front,
  });
  expect(opened.code, opened.stderr || opened.stdout).toBeNull();
  expect(opened.calls.map(({ command }) => command)).toEqual(['lease_heartbeat', 'open']);
  const open = opened.calls[1];
  expect(allocate?.flags?.daemonBaseUrl).toBe(hostedDevice.attach.daemonBaseUrl);
  expect(allocate?.meta?.leaseProvider).toBe('proxy');
  expect(typeof allocate?.meta?.leaseId).toBe('string');
  expect(open?.meta?.leaseId).toBe(allocate?.meta?.leaseId);
  expect(open?.meta?.tenantId).toBe(allocate?.meta?.tenantId);
  expect(open?.meta?.runId).toBe(allocate?.meta?.runId);
  expect(open?.meta?.clientId).toBe(allocate?.meta?.clientId);
  expect(open?.meta?.deviceKey).toBeTypeOf('string');
  expect(opened.transportOptions[0]).toMatchObject({
    authToken: hostedDevice.attach.daemonAuthToken,
  });
  expect(
    (await runCliCapture(['disconnect', '--json'], { env, sendToDaemon: front })).code,
  ).toBeNull();
});

test('a proxy-front command after open carries the lease scope the front refuses without', async () => {
  const env = cloudEnv();
  stubCloudApi(proxyFrontDevice);
  const served = withLeaseAllocation();
  expect((await runCliCapture(connectArgs, { env, sendToDaemon: served })).code).toBeNull();
  const opened = await runCliCapture(['open', 'com.apple.Preferences', '--json'], {
    env,
    sendToDaemon: served,
  });
  expect(opened.code).toBeNull();

  const snapshot = await runCliCapture(['snapshot', '-i', '--json'], {
    env,
    sendToDaemon: served,
  });
  expect(snapshot.code, snapshot.stderr || snapshot.stdout).toBeNull();
  const sent = snapshot.calls.find((call) => call.command === 'snapshot');
  expect(snapshot.calls.map(({ command }) => command)).toEqual(['lease_heartbeat', 'snapshot']);
  expect(sent?.meta?.tenantId).toBeTypeOf('string');
  expect(sent?.meta?.runId).toBeTypeOf('string');
  expect(sent?.meta?.leaseId).toBeTypeOf('string');
  const openCall = opened.calls.find((call) => call.command === 'open');
  expect(sent?.meta?.clientId).toBe(openCall?.meta?.clientId);
  expect(sent?.meta?.deviceKey).toBe(openCall?.meta?.deviceKey);

  const closed = await runCliCapture(['close', '--json'], { env, sendToDaemon: served });
  expect(closed.code, closed.stderr || closed.stdout).toBeNull();
  const [close] = closed.calls;
  expect(close?.command).toBe('close');
  expect(close?.meta?.leaseId).toBe(sent?.meta?.leaseId);
  expect(
    (await runCliCapture(['disconnect', '--json'], { env, sendToDaemon: served })).code,
  ).toBeNull();
});

test('a refused disconnect leaves the original proxy-front lease usable', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  const fetchMock = stubCloudApi(proxyFrontDevice);
  const sendToDaemon = withLeaseAllocation();
  expect((await runCliCapture(connectArgs, { env, sendToDaemon })).code).toBeNull();
  const opened = await runCliCapture(['open', 'com.apple.Preferences', '--json'], {
    env,
    sendToDaemon,
  });
  expect(opened.code).toBeNull();
  const attachment = fs.readFileSync(cloudAttachmentPath(location), 'utf8');

  const refused = await runCliCapture(['disconnect', '--json'], {
    env: { ...env, AGENT_DEVICE_CLOUD_API_KEY: 'other-account-api-key' },
    sendToDaemon,
  });
  expect(JSON.parse(refused.stdout).error.details.reason).toBe(
    'cloud_connection_credential_mismatch',
  );
  expect(refused.calls).toEqual([]);
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(fs.readFileSync(cloudAttachmentPath(location), 'utf8')).toBe(attachment);

  const snapshot = await runCliCapture(['snapshot', '--json'], { env, sendToDaemon });
  expect(snapshot.code, snapshot.stdout).toBeNull();
  expect(snapshot.calls.map(({ command }) => command)).toEqual(['lease_heartbeat', 'snapshot']);
  expect(snapshot.calls[1]?.meta?.leaseId).toBe(opened.calls[1]?.meta?.leaseId);

  const ended = await runCliCapture(['disconnect', '--json'], { env, sendToDaemon });
  expect(ended.code, ended.stdout).toBeNull();
  expect(ended.calls.map(({ command }) => command)).toEqual(['lease_release']);
  expect(fetchMock.mock.calls.map(([, init]) => init.method)).toEqual(['POST', 'DELETE']);
});

test('disconnect after close ends cleanly: the lease close ended is not released again', async () => {
  const env = cloudEnv();
  stubCloudApi(proxyFrontDevice);
  const served = withLeaseAllocation();
  expect((await runCliCapture(connectArgs, { env, sendToDaemon: served })).code).toBeNull();
  expect(
    (
      await runCliCapture(['open', 'com.apple.Preferences', '--json'], {
        env,
        sendToDaemon: served,
      })
    ).code,
  ).toBeNull();
  const closed = await runCliCapture(['close', '--json'], { env, sendToDaemon: served });
  expect(closed.code, closed.stderr || closed.stdout).toBeNull();

  const disconnected = await runCliCapture(['disconnect', '--json'], {
    env,
    sendToDaemon: served,
  });
  expect(disconnected.code, disconnected.stderr || disconnected.stdout).toBeNull();
  expect(JSON.parse(disconnected.stdout).data.leaseReleaseError).toBeUndefined();
  expect(disconnected.calls.map(({ command }) => command)).not.toContain('lease_release');
});

test('a proxy-front attachment serves a command before open under its connect-time lease, and a daemon attachment sends none', async () => {
  const proxyEnv = cloudEnv();
  stubCloudApi(proxyFrontDevice);
  const front = withLeaseAllocation();
  const connected = await runCliCapture(connectArgs, { env: proxyEnv, sendToDaemon: front });
  expect(connected.code).toBeNull();
  const served = await runCliCapture(['snapshot', '--json'], {
    env: proxyEnv,
    sendToDaemon: front,
  });
  expect(served.code, served.stderr || served.stdout).toBeNull();
  expect(served.calls.map(({ command }) => command)).toEqual(['lease_heartbeat', 'snapshot']);
  expect(served.calls[1]?.meta?.leaseId).toBe(connected.calls[0]?.meta?.leaseId);
  expect(
    (await runCliCapture(['disconnect', '--json'], { env: proxyEnv, sendToDaemon: front })).code,
  ).toBeNull();

  const daemonEnv = cloudEnv();
  stubCloudApi();
  expect((await runCliCapture(connectArgs, { env: daemonEnv })).code).toBeNull();
  const sent = await runCliCapture(['snapshot', '--json'], { env: daemonEnv });
  expect(sent.code).toBeNull();
  expect(sent.calls.map(({ command }) => command)).toEqual(['snapshot']);
  expect((await runCliCapture(['disconnect', '--json'], { env: daemonEnv })).code).toBeNull();
});

test('a DELETE 404 preserves the proxy-front lease until a confirmed broker release', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  const fetchMock = stubCloudApi(proxyFrontDevice);
  const front = withLeaseAllocation();
  const sendToDaemon = vi.fn(front);
  expect((await runCliCapture(connectArgs, { env, sendToDaemon })).code).toBeNull();
  const opened = await runCliCapture(['open', 'com.apple.Preferences', '--json'], {
    env,
    sendToDaemon,
  });
  expect(opened.code).toBeNull();
  const leaseId = opened.calls.find(({ command }) => command === 'open')?.meta?.leaseId;
  expect(typeof leaseId).toBe('string');
  const record = readCloudConnection(location);
  const attachment = fs.readFileSync(cloudAttachmentPath(location), 'utf8');

  fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));
  const refused = await runCliCapture(['disconnect', '--json'], { env, sendToDaemon });
  expect(JSON.parse(refused.stdout).error.details.reason).toBe('cloud_session_not_found');
  expect(refused.calls).toEqual([]);
  expect(readCloudConnection(location)).toEqual(record);
  expect(fs.readFileSync(cloudAttachmentPath(location), 'utf8')).toBe(attachment);
  const snapshot = await runCliCapture(['snapshot', '--json'], { env, sendToDaemon });
  expect(snapshot.code, snapshot.stdout).toBeNull();
  expect(snapshot.calls.find(({ command }) => command === 'snapshot')?.meta?.leaseId).toBe(leaseId);

  sendToDaemon.mockClear();
  fetchMock.mockImplementationOnce(async () => {
    expect(sendToDaemon).not.toHaveBeenCalled();
    expect(fs.readFileSync(cloudAttachmentPath(location), 'utf8')).toBe(attachment);
    return new Response(null, { status: 204 });
  });
  const disconnected = await runCliCapture(['disconnect', '--json'], { env, sendToDaemon });
  expect(disconnected.code, disconnected.stderr || disconnected.stdout).toBeNull();
  expect(disconnected.calls).toMatchObject([
    {
      command: 'lease_release',
      flags: { daemonBaseUrl: hostedDevice.attach.daemonBaseUrl },
      meta: { leaseId },
    },
  ]);
  expect(disconnected.transportOptions[0]?.authToken).toBe(hostedDevice.attach.daemonAuthToken);
  expect(JSON.parse(disconnected.stdout).data.leaseReleaseError).toBeUndefined();
  expect(fs.existsSync(cloudAttachmentPath(location))).toBe(false);
  expect(readCloudConnection(location)).toBeNull();
});

test.each(['succeeds', 'fails', 'times out'] as const)(
  'forget clears state when proxy-front lease release %s',
  async (outcome) => {
    const env = cloudEnv();
    const location = locationOf(env);
    const attachment = cloudAttachmentPath(location);
    const broker = stubCloudApi(proxyFrontDevice);
    const front = withLeaseAllocation();
    const connected = await runCliCapture(connectArgs, { env, sendToDaemon: front });
    expect(connected.code).toBeNull();
    const opened = await runCliCapture(['open', 'com.apple.Preferences', '--json'], {
      env,
      sendToDaemon: front,
    });
    expect(opened.code).toBeNull();

    let attachmentWasPresent = false;
    let markReleaseStarted!: () => void;
    const releaseStarted = new Promise<void>((resolve) => {
      markReleaseStarted = resolve;
    });
    if (outcome === 'times out') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const forgetting = runCliCapture(
      ['disconnect', '--forget', '--session', location.session, '--json'],
      {
        env: { ...env, AGENT_DEVICE_CLOUD_API_KEY: undefined },
        sendToDaemon: async (request) => {
          attachmentWasPresent = fs.existsSync(attachment);
          markReleaseStarted();
          if (outcome === 'times out') await new Promise<void>(() => {});
          if (outcome === 'fails')
            return {
              ok: false,
              error: { code: 'COMMAND_FAILED', message: 'fixture release failure' },
            };
          return await front(request);
        },
      },
    );
    if (outcome === 'times out') {
      await releaseStarted;
      await vi.advanceTimersByTimeAsync(2000);
    }
    const forgotten = await forgetting;
    expect(forgotten.code, forgotten.stdout).toBeNull();
    expect(forgotten.calls.map(({ command }) => command)).toEqual(['lease_release']);
    expect(forgotten.calls[0]?.meta?.leaseId).toBe(connected.calls[0]?.meta?.leaseId);
    expect(forgotten.transportOptions[0]?.authToken).toBe(hostedDevice.attach.daemonAuthToken);
    expect(forgotten.stderr).toContain(
      'A rental may still exist on the hosted broker until its deadline.',
    );
    expect(attachmentWasPresent).toBe(true);
    expect(readCloudConnection(location)).toBeNull();
    expect(readRemoteConnectionState(location)).toBeNull();
    expect(fs.existsSync(attachment)).toBe(false);
    expect(broker.mock.calls.map(([, init]) => init.method)).toEqual(['POST']);
  },
);

test('disconnect sends no lease release for a daemon attachment without the proxy-front field', async () => {
  const env = cloudEnv();
  stubCloudApi();
  expect((await runCliCapture(connectArgs, { env })).code).toBeNull();
  const disconnected = await runCliCapture(['disconnect', '--json'], {
    env,
    sendToDaemon: withLeaseAllocation(),
  });
  expect(disconnected.code).toBeNull();
  expect(disconnected.calls).toEqual([]);
});

test('a failed proxy-front lease release keeps the connection until a disconnect confirms it', async () => {
  const env = cloudEnv();
  stubCloudApi(proxyFrontDevice);
  const front = withLeaseAllocation();
  expect((await runCliCapture(connectArgs, { env, sendToDaemon: front })).code).toBeNull();
  expect(
    (
      await runCliCapture(['open', 'com.apple.Preferences', '--json'], {
        env,
        sendToDaemon: front,
      })
    ).code,
  ).toBeNull();

  const disconnected = await runCliCapture(['disconnect', '--json'], {
    env,
    sendToDaemon: async () => ({
      ok: false,
      error: { code: 'COMMAND_FAILED', message: 'the proxy front is unreachable' },
    }),
  });
  expect(disconnected.code).toBe(1);
  expect(JSON.parse(disconnected.stdout).error.details).toMatchObject({
    reason: 'cloud_lease_release_unconfirmed',
    cause: 'the proxy front is unreachable',
  });
  expect(fs.existsSync(cloudAttachmentPath(locationOf(env)))).toBe(true);
  expect(readRemoteConnectionState(locationOf(env))?.leaseId).toBeTypeOf('string');

  // The broker already ended the booking; the retry needs only the lease release.
  const retried = await runCliCapture(['disconnect', '--json'], { env, sendToDaemon: front });
  expect(retried.code, retried.stdout).toBeNull();
  expect(retried.calls.map(({ command }) => command)).toEqual(['lease_release']);
  expect(fs.existsSync(cloudAttachmentPath(locationOf(env)))).toBe(false);
  expect(readCloudConnection(locationOf(env))).toBeNull();
});

test('a proxy-front command ignores a lease id passed on its command line', async () => {
  const env = cloudEnv();
  stubCloudApi(proxyFrontDevice);
  const front = withLeaseAllocation();
  const connected = await runCliCapture(connectArgs, { env, sendToDaemon: front });
  expect(connected.code).toBeNull();
  const allocate = connected.calls.find((call) => call.command === 'lease_allocate');
  const opened = await runCliCapture(
    ['open', 'com.apple.Preferences', '--lease-id', 'caller-supplied-lease', '--json'],
    { env, sendToDaemon: front },
  );
  expect(opened.code, opened.stderr || opened.stdout).toBeNull();
  const open = opened.calls.find((call) => call.command === 'open');
  expect(typeof allocate?.meta?.leaseId).toBe('string');
  expect(open?.meta?.leaseId).toBe(allocate?.meta?.leaseId);
  expect(open?.meta?.leaseId).not.toBe('caller-supplied-lease');
  expect(
    (await runCliCapture(['disconnect', '--json'], { env, sendToDaemon: front })).code,
  ).toBeNull();
});

test('a connect replacement whose proxy-front lease release fails keeps the connection', async () => {
  const env = cloudEnv();
  stubCloudApi(proxyFrontDevice);
  const front = withLeaseAllocation();
  expect((await runCliCapture(connectArgs, { env, sendToDaemon: front })).code).toBeNull();
  expect(
    (
      await runCliCapture(['open', 'com.apple.Preferences', '--json'], {
        env,
        sendToDaemon: front,
      })
    ).code,
  ).toBeNull();

  const replaced = await runCliCapture([...connectArgs, '--force'], {
    env,
    sendToDaemon: async () => ({
      ok: false,
      error: { code: 'COMMAND_FAILED', message: 'the proxy front is unreachable' },
    }),
  });
  expect(replaced.code).toBe(1);
  expect(JSON.parse(replaced.stdout).error.details.reason).toBe('cloud_lease_release_unconfirmed');
  expect(replaced.calls.map(({ command }) => command)).toEqual(['lease_release']);
  expect(
    (await runCliCapture(['disconnect', '--json'], { env, sendToDaemon: front })).code,
  ).toBeNull();
});
