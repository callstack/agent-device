import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const udid = process.argv[2];
assert.match(
  udid ?? '',
  /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i,
  'Pass a booted iOS Simulator UDID',
);
const bundle = 'dev.agentdevice.voiceprobe';
const sim = (...args) => execFileSync('xcrun', ['simctl', ...args], { encoding: 'utf8' }).trim();
const cli = (...args) =>
  execFileSync(
    process.execPath,
    ['bin/agent-device.mjs', ...args, '--session', `voice-probe-${process.pid}`],
    { stdio: 'inherit' },
  );
assert.ok(!sim('listapps', udid).includes(bundle), 'Refusing to replace an installed probe');
const dir = mkdtempSync(join(tmpdir(), 'voice-'));
let installed = false;
try {
  execFileSync('bash', ['test/voice/build-probe.sh', dir], { stdio: 'inherit' });
  sim('install', udid, join(dir, 'VoiceProbe.app'));
  installed = true;
  sim('privacy', udid, 'grant', 'microphone', bundle);
  const log = join(sim('get_app_container', udid, bundle, 'data'), 'tmp', 'levels.txt');
  const rows = () =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .split('\n')
          .slice(0, -1)
          .map((line) => line.split(' ').map(Number))
      : [];
  const tone = join(dir, 'tone.wav');
  const wav = Buffer.alloc(44 + 48000 * 2);
  wav.write('RIFF');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(48000, 24);
  wav.writeUInt32LE(96000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  for (let i = 0; i < 48000; i++)
    wav.writeInt16LE(Math.round(16384 * Math.sin((2 * Math.PI * 660 * i) / 48000)), 44 + 2 * i);
  writeFileSync(tone, wav);
  try {
    cli('open', bundle, '--udid', udid, '--platform', 'ios', '--voice');
    for (let i = 0; i < 100 && rows().length < 6; i++) await wait(100);
    const initial = rows();
    assert.ok(
      initial.length >= 6 && initial.every(([, rms]) => rms < 0.0001),
      'Expected initial silence',
    );
    cli('mic', 'play', tone);
    await wait(700);
    const samples = rows().slice(initial.length);
    const seconds = samples.reduce(
      (sum, [dt, rms, hz]) =>
        sum + (rms > 0.1 && Math.abs(hz - 660) <= Math.max(10, 1.1 / dt) ? dt : 0),
      0,
    );
    assert.ok(seconds > 0.8 && seconds < 1.2, `Expected one second of 660 Hz, got ${seconds}s`);
    assert.ok(
      samples.slice(-4).every(([, rms]) => rms < 0.0001),
      'Expected trailing silence',
    );
    console.log(`Silence, ${seconds.toFixed(3)}s of 660 Hz, silence`);
  } finally {
    cli('close');
  }
} finally {
  if (installed) sim('uninstall', udid, bundle);
  rmSync(dir, { recursive: true, force: true });
}
