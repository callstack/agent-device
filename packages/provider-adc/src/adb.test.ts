import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { mkdtempForTest } from '@agent-device/test-kit';
import { expect, it } from 'vitest';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { sampleAndroidFramePerf } from '@agent-device/platform-android/mechanics';
import { createAdbProvider } from './adb.ts';

it.skipIf(process.platform === 'win32')(
  'routes both ADB entry points to the live lease on every call',
  async () => {
    const sdk = await mkdtempForTest('adc-route-');
    const tools = path.join(sdk, 'platform-tools');
    await mkdir(tools);
    const adb = path.join(tools, 'adb');
    await writeFile(
      adb,
      '#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)))',
      { mode: 0o700 },
    );
    let live = true;
    const provider = createAdbProvider(
      'leased',
      () => {
        if (!live) throw new Error('closed');
        return 'localfilesystem:/private/server';
      },
      { ...process.env, ANDROID_HOME: sdk },
    );
    const result = await provider.exec(['get-state']);
    expect(JSON.parse(result.stdout)).toEqual([
      '-s',
      'leased',
      '-L',
      'localfilesystem:/private/server',
      'get-state',
    ]);
    const child = provider.spawn!(['wait-for-device', 'get-state']);
    let output = '';
    child.stdout?.on('data', (chunk) => {
      output += chunk;
    });
    await new Promise<void>((resolve, reject) => {
      child.once('close', () => resolve());
      child.on('error', reject);
    });
    expect(JSON.parse(output)).toEqual([
      '-s',
      'leased',
      '-L',
      'localfilesystem:/private/server',
      'wait-for-device',
      'get-state',
    ]);
    for (const args of [
      ['-s', 'foreign', 'get-state'],
      ['-L', 'tcp:localhost:5037', 'devices'],
      ['wait-for-device', 'kill-server'],
    ]) {
      await expect(provider.exec(args)).rejects.toThrow();
      expect(() => provider.spawn!(args)).toThrow();
    }
    await expect(provider.exec(['get-state'], { serverPort: 5037 })).rejects.toThrow();
    live = false;
    await expect(provider.exec(['get-state'])).rejects.toThrow('closed');
    expect(() => provider.spawn!(['get-state'])).toThrow('closed');
  },
);

it.skipIf(process.platform === 'win32')(
  'reports a shell stream that closed without an exit status as a retriable dropped connection',
  async () => {
    const sdk = await mkdtempForTest('adc-stream-');
    const tools = path.join(sdk, 'platform-tools');
    await mkdir(tools);
    // The adb client exits 255 with no stderr when the shell v2 stream closes before the exit packet.
    await writeFile(
      path.join(tools, 'adb'),
      [
        '#!/usr/bin/env node',
        "const command = process.argv.slice(2).join(' ');",
        "if (command.includes('framestats')) { process.stdout.write('Applications Graphics'); process.exit(255); }",
        "if (command.includes('refused')) { process.stderr.write('Error: refused'); process.exit(255); }",
        'process.exit(255);',
      ].join('\n'),
      { mode: 0o700 },
    );
    const provider = createAdbProvider('leased', () => 'localfilesystem:/private/server', {
      ...process.env,
      ANDROID_HOME: sdk,
    });
    const device: DeviceInfo = {
      platform: 'android',
      kind: 'device',
      id: 'leased',
      name: 'ADC Android phone',
      booted: true,
      target: 'mobile',
    };

    const error = await sampleAndroidFramePerf(device, 'com.example', { adb: provider.exec }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).details).toMatchObject({
      exitCode: 255,
      adbFailure: 'connection_dropped',
      retriable: true,
      metric: 'fps',
    });

    const tolerated = await provider.exec(['shell', 'dumpsys gfxinfo com.example framestats'], {
      allowFailure: true,
    });
    expect(tolerated.failure).toMatchObject({ reason: 'connection_dropped', retriable: true });

    // A device command that exits 255 and says why keeps its own failure.
    const refused = await provider.exec(['shell', 'refused'], { allowFailure: true });
    expect(refused.failure).toBeUndefined();
    // Only device shell streams carry an exit status.
    const install = await provider.exec(['install', 'app.apk'], { allowFailure: true });
    expect(install.failure).toBeUndefined();
  },
);

it.skipIf(process.platform === 'win32')(
  'turns adb install verification off for each install and restores the device value',
  async () => {
    const sdk = await mkdtempForTest('adc-verifier-');
    const tools = path.join(sdk, 'platform-tools');
    await mkdir(tools);
    const setting = path.join(sdk, 'setting');
    const log = path.join(sdk, 'log');
    // A device whose global setting lives in a file; each install records the value it ran under.
    await writeFile(
      path.join(tools, 'adb'),
      [
        '#!/usr/bin/env node',
        "const fs = require('node:fs');",
        `const setting = ${JSON.stringify(setting)};`,
        `const log = ${JSON.stringify(log)};`,
        "const command = process.argv.slice(6).join(' ');",
        "const value = () => (fs.existsSync(setting) ? fs.readFileSync(setting, 'utf8') : 'null');",
        "if (command.includes('settings get')) process.stdout.write(value() + '\\n');",
        "else if (command.includes('settings delete')) fs.rmSync(setting);",
        "else if (command.includes('settings put')) fs.writeFileSync(setting, command.trim().split(' ').at(-1));",
        "else if (command.startsWith('install')) { fs.appendFileSync(log, 'install ' + value() + '\\n'); process.stdout.write('Success'); }",
      ].join('\n'),
      { mode: 0o700 },
    );
    const provider = createAdbProvider('leased', () => 'localfilesystem:/private/server', {
      ...process.env,
      ANDROID_HOME: sdk,
    });

    await writeFile(setting, '1');
    await Promise.all([
      provider.exec(['install', '-r', 'helper.apk']),
      provider.exec(['install', '-r', 'app.apk']),
    ]);
    expect(await readFile(log, 'utf8')).toBe('install 0\ninstall 0\n');
    expect(await readFile(setting, 'utf8')).toBe('1');

    // An unset value reads as on, so the install restores it to unset.
    await provider.exec(['shell', 'settings', 'delete', 'global', 'verifier_verify_adb_installs']);
    await provider.exec(['install', '-r', 'helper.apk']);
    expect(await readFile(log, 'utf8')).toBe('install 0\ninstall 0\ninstall 0\n');
    await expect(readFile(setting, 'utf8')).rejects.toThrow();
  },
);
