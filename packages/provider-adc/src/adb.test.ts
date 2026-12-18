import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { mkdtempForTest } from '@agent-device/test-kit';
import { expect, it } from 'vitest';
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

const FRAMESTATS = [
  'Stats since: 123456789ns',
  '---PROFILEDATA---',
  'Flags,IntendedVsync,Vsync,OldestInputEvent,NewestInputEvent,HandleInputStart,AnimationStart,PerformTraversalsStart,DrawStart,SyncQueued,SyncStart,IssueDrawCommandsStart,SwapBuffers,FrameCompleted,DequeueBufferDuration,QueueBufferDuration,GpuCompleted',
  '0,1000000000,1000000000,0,0,0,0,0,0,0,0,0,0,1010000000,0,0,1010000000',
  '0,1016666667,1016666667,0,0,0,0,0,0,0,0,0,0,1034666667,0,0,1034666667',
  '---PROFILEDATA---',
].join('\n');

/** A lease adb whose first `drops` framestats reads lose their shell stream before the exit status. */
async function droppingLease(drops: number) {
  const sdk = await mkdtempForTest('adc-stream-');
  const tools = path.join(sdk, 'platform-tools');
  await mkdir(tools);
  const counter = path.join(sdk, 'drops');
  const output = path.join(sdk, 'framestats');
  await writeFile(counter, String(drops));
  await writeFile(output, FRAMESTATS);
  // The adb client exits 255 with no stderr when the shell v2 stream closes before the exit packet.
  await writeFile(
    path.join(tools, 'adb'),
    [
      '#!/usr/bin/env node',
      "const fs = require('node:fs');",
      `const counter = ${JSON.stringify(counter)};`,
      `const output = ${JSON.stringify(output)};`,
      "const command = process.argv.slice(6).join(' ');",
      "const left = Number(fs.readFileSync(counter, 'utf8'));",
      "if (command.includes('framestats') && left > 0) { fs.writeFileSync(counter, String(left - 1)); process.stdout.write('Applications Graphics'); process.exit(255); }",
      "if (command.includes('framestats')) process.stdout.write(fs.readFileSync(output, 'utf8'));",
      "else if (command.includes('refused')) { process.stderr.write('Error: refused'); process.exit(255); }",
      "else if (command.includes('install')) process.exit(255);",
    ].join('\n'),
    { mode: 0o700 },
  );
  const provider = createAdbProvider('leased', () => 'localfilesystem:/private/server', {
    ...process.env,
    ANDROID_HOME: sdk,
  });
  const device: Parameters<typeof sampleAndroidFramePerf>[0] = {
    platform: 'android',
    kind: 'device',
    id: 'leased',
    name: 'ADC Android phone',
    booted: true,
    target: 'mobile',
  };
  return {
    provider,
    sample: async () => await sampleAndroidFramePerf(device, 'com.example', { adb: provider.exec }),
  };
}

it.skipIf(process.platform === 'win32')(
  'reads frame stats again once after the lease drops the first shell stream',
  async () => {
    const { sample } = await droppingLease(1);
    await expect(sample()).resolves.toMatchObject({ totalFrameCount: 2, droppedFrameCount: 1 });
  },
);

it.skipIf(process.platform === 'win32')(
  'reports a shell stream that closed without an exit status as a retriable dropped connection',
  async () => {
    const { provider, sample } = await droppingLease(3);
    await expect(sample()).rejects.toMatchObject({
      details: {
        exitCode: 255,
        adbFailure: 'connection_dropped',
        retriable: true,
        metric: 'fps',
      },
    });

    const tolerated = await provider.exec(['shell', 'dumpsys gfxinfo com.example framestats'], {
      allowFailure: true,
    });
    expect(tolerated.failure).toMatchObject({ reason: 'connection_dropped', retriable: true });

    // A device command that exits 255 and says why keeps its own failure.
    const refused = await provider.exec(['shell', 'refused'], { allowFailure: true });
    expect(refused.failure).toBeUndefined();
    // Only device shell streams carry an exit status, and a dropped install is never retried.
    const install = await provider.exec(['install', 'app.apk'], { allowFailure: true });
    expect(install).toMatchObject({ exitCode: 255 });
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
        "if (command.includes('settings get')) console.log(value());",
        "else if (command.includes('settings delete')) fs.rmSync(setting);",
        "else if (command.includes('settings put')) fs.writeFileSync(setting, command.trim().split(' ').at(-1));",
        "else if (command.startsWith('install')) { fs.appendFileSync(log, `install ${value()};`); process.stdout.write('Success'); }",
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
    expect(await readFile(log, 'utf8')).toBe('install 0;install 0;');
    expect(await readFile(setting, 'utf8')).toBe('1');

    // An unset value reads as on, so the install restores it to unset.
    await provider.exec(['shell', 'settings', 'delete', 'global', 'verifier_verify_adb_installs']);
    await provider.exec(['install', '-r', 'helper.apk']);
    expect(await readFile(log, 'utf8')).toBe('install 0;install 0;install 0;');
    await expect(readFile(setting, 'utf8')).rejects.toThrow();
  },
);
