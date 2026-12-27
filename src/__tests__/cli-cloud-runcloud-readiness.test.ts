import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { pluginHome, selectPlugin } from '@agent-device/test-kit';
import { runCliCapture } from './cli-capture.ts';
import { attachmentDaemon } from './cli-cloud-attachment-daemon.fixtures.ts';
import { cloudEnv, hostedDevice, stubFetchWithReceipts } from './cli-cloud-session.fixtures.ts';

const plugin = '@run-cloud/agent-device';
const apiUrl = 'https://runcloud.example';
const sessionId = 'booked-guest';

afterEach(() => {
  vi.unstubAllGlobals();
});

function bookedSession(platform: string) {
  const claims = {
    aud: 'serve-sim',
    scope: 'serve-sim.embed',
    project_id: `run-cloud:${platform}:${sessionId}`,
  };
  return {
    ...hostedDevice,
    vendor: 'runcloud',
    transport: 'plugin',
    platform,
    attach: {
      kind: 'plugin',
      plugin,
      token: `eyJhbGciOiJmaXh0dXJlIn0.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.fixture`,
      expiresAt: hostedDevice.deadlineAt,
      data: { apiUrl },
    },
  };
}

function guestScreen(platform: string) {
  const ios = platform === 'ios';
  const size = { width: 390, height: 844 };
  return {
    schemaVersion: 1,
    platform,
    capturedAt: new Date().toISOString(),
    screen: { ...size, unit: ios ? 'points' : 'pixels' },
    nodeCount: 1,
    truncated: false,
    roots: [
      {
        id: 'guest',
        path: '0',
        role: 'application',
        label: 'Home',
        value: null,
        identifier: null,
        bounds: { x: 0, y: 0, ...size },
        states: {
          enabled: true,
          focused: null,
          selected: null,
          checked: null,
          expanded: null,
          focusable: null,
          clickable: null,
          scrollable: null,
          editable: false,
          secure: false,
        },
        native: ios
          ? {
              platform,
              type: 'Application',
              roleDescription: null,
              subrole: null,
              title: null,
              help: null,
            }
          : {
              platform,
              className: 'android.view.View',
              packageName: 'com.android.launcher',
              resourceId: null,
              contentDescription: null,
              checkable: false,
              longClickable: false,
              password: false,
            },
        children: [],
      },
    ],
  };
}

test.each([
  { platform: 'ios', device: 'iphone-17e', os: 'iOS 26' },
  { platform: 'android', device: 'android-phone', os: 'Android 14' },
])(
  'connect cloud probes the same run.cloud guest booked for $device on $os',
  async ({ platform, device, os }) => {
    const { home, env: pluginEnv } = pluginHome();
    const env = { ...cloudEnv(), ...pluginEnv };
    const source = path.resolve(import.meta.dirname, '../../packages/router/node_modules', plugin);
    fs.cpSync(fs.realpathSync(source), selectPlugin(home, plugin, ''), { recursive: true });

    const booking = bookedSession(platform);
    const guest = `/run-cloud/${platform}/${sessionId}`;
    const requests: string[] = [];
    const bookings: unknown[] = [];
    stubFetchWithReceipts(async (input, init) => {
      const url = new URL(input);
      if (url.origin === env.AGENT_DEVICE_CLOUD_BASE_URL && init.method === 'POST') {
        bookings.push(JSON.parse(String(init.body)));
        return Response.json(booking, { status: 201 });
      }
      if (url.origin !== apiUrl) return new Response(null, { status: 404 });
      requests.push(`${init.method} ${url.pathname}`);
      if (url.pathname === guest) {
        return Response.json({ id: sessionId, platform, status: 'active', osVersion: os });
      }
      if (url.pathname === `${guest}/accessibility`) return Response.json(guestScreen(platform));
      return new Response(null, { status: 404 });
    });

    const connected = await runCliCapture(
      [
        'connect',
        'cloud',
        '--platform',
        platform,
        '--vendor',
        'runcloud',
        '--device',
        device,
        '--os',
        os,
        '--json',
      ],
      { env, sendToDaemon: attachmentDaemon(env) },
    );

    expect(connected.code, connected.stdout + connected.stderr).toBeNull();
    expect(bookings).toEqual([
      expect.objectContaining({ vendor: 'runcloud', platform, device, os }),
    ]);
    const allocation = connected.calls.find(({ command }) => command === 'lease_allocate');
    expect(allocation?.meta?.leaseProvider).toBe('runcloud');
    expect(allocation?.flags?.device).toBeUndefined();
    expect(allocation?.flags?.osVersion).toBeUndefined();
    expect(allocation?.flags?.providerOsVersion).toBeUndefined();
    expect(connected.calls.map(({ command }) => command)).toEqual([
      'lease_allocate',
      'settings',
      'snapshot',
    ]);
    expect(requests).toEqual([`GET ${guest}`, `GET ${guest}/accessibility`]);
    expect(JSON.parse(connected.stdout).data.ready).toBe(true);
  },
);
