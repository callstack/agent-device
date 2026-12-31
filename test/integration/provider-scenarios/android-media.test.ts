import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { parseReplayScriptDetailed } from '@agent-device/ad-script';
import { assertRpcError } from './assertions.ts';
import { createAndroidSettingsWorld } from './android-world.ts';

const PHOTO = Buffer.from([0xff, 0xd8, 0xff, 0xda, 0xff, 0xd9]);

function mediaCalls(calls: readonly string[][]): string[][] {
  return calls.filter(
    (call) => call[0] === 'push' || /scan_file|media\/external|rm -f/.test(call.join(' ')),
  );
}

async function createMediaWorld(options: { sdk?: string; row?: string } = {}) {
  const ok = (stdout = '') => ({ stdout, stderr: '', exitCode: 0 });
  return await createAndroidSettingsWorld({
    onAdbExec: (args) => {
      const command = args.join(' ');
      if (command.includes('ro.build.version.sdk')) return ok(`${options.sdk ?? '35'}\n`);
      if (command.includes('get-current-user')) return ok('0\n');
      if (command.includes('media/external')) {
        return ok(options.row ?? 'Row: 0 width=640, height=480\n');
      }
      if (args[0] === 'push' || /scan_file|rm -f/.test(command)) return ok();
      return undefined;
    },
  });
}

test('Provider-backed integration Android media add pushes, scans and confirms the photo and records the command', async () => {
  const world = await createMediaWorld();
  const photo = path.join(world.tempRoot, `mom's receipt (1).jpg`);
  fs.writeFileSync(photo, PHOTO);
  try {
    const client = world.daemon.client();
    await client.apps.open({ app: 'settings', ...world.selection, saveScript: true });

    const result = await client.command.media({ action: 'add', path: photo, ...world.selection });

    assert.match(result.fileName, /^mom_s_receipt_1_-[0-9a-f]{8}\.jpg$/);
    assert.deepEqual(result, {
      action: 'add',
      platform: 'android',
      fileName: result.fileName,
      message: `Added photo to the gallery: ${result.fileName}`,
    });
    const [push, scan, query, ...rest] = mediaCalls(world.adbCalls);
    const devicePath = `/storage/emulated/0/Pictures/${result.fileName}`;
    assert.deepEqual(push, ['push', photo, devicePath]);
    assert.ok(scan?.join(' ').includes(devicePath));
    assert.ok(query?.join(' ').includes(result.fileName));
    assert.deepEqual(rest, []);

    await client.command.wait({ selector: 'label="Apps"', ...world.selection });
    const published = await client.sessions.saveScript({
      path: path.join(world.tempRoot, 'media.ad'),
    });
    const { actions } = parseReplayScriptDetailed(fs.readFileSync(published.savedScript, 'utf8'));
    assert.deepEqual(
      actions.filter((action) => action.command === 'media').map((action) => action.positionals),
      [['add', photo]],
    );
  } finally {
    await world.close();
  }
});

test('Provider-backed integration Android media add removes a photo that the gallery cannot read', async () => {
  const world = await createMediaWorld({ row: 'Row: 0 width=NULL, height=NULL\n' });
  const photo = path.join(world.tempRoot, 'cut.jpg');
  fs.writeFileSync(photo, PHOTO);
  try {
    await world.daemon.client().apps.open({ app: 'settings', ...world.selection });

    const data = assertRpcError(
      await world.daemon.callCommand('media', ['add', photo], world.selection),
      500,
      'COMMAND_FAILED',
      /could not read the photo/,
    );

    assert.equal((data.details as Record<string, unknown>)?.reason, 'media-photo-not-readable');
    const calls = mediaCalls(world.adbCalls);
    assert.equal(calls.length, 4);
    assert.ok(calls[3]?.join(' ').includes(`rm -f ${calls[0]![2]}`));
  } finally {
    await world.close();
  }
});

test('Provider-backed integration Android media add refuses Android 10 and a file that is not a photo without a push', async () => {
  const world = await createMediaWorld({ sdk: '29' });
  const photo = path.join(world.tempRoot, 'photo.jpg');
  const text = path.join(world.tempRoot, 'text.jpg');
  fs.writeFileSync(photo, PHOTO);
  fs.writeFileSync(text, 'hello');
  try {
    await world.daemon.client().apps.open({ app: 'settings', ...world.selection });

    const old = await world.daemon.callCommand('media', ['add', photo], world.selection);
    assertRpcError(old, 500, 'UNSUPPORTED_OPERATION', /Android 11/);
    const broken = await world.daemon.callCommand('media', ['add', text], world.selection);
    assertRpcError(broken, 400, 'INVALID_ARGS', /Not a JPEG or PNG photo/);

    assert.deepEqual(mediaCalls(world.adbCalls), []);
  } finally {
    await world.close();
  }
});
