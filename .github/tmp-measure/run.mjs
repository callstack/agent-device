// Measurement only: first use, then the same steps on the idle machine. Every line has a ms clock.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
const dir = process.env.MEASURE_DIR;
const log = (o) => {
  const line = JSON.stringify({ t: Date.now(), ...o });
  fs.appendFileSync(`${dir}/steps.ndjson`, `${line}\n`);
  console.log(line.slice(0, 400));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const { MEASURE_DIR: _dir, NODE_OPTIONS: _options, ...plainEnv } = process.env;
const step = (name, file, args, { quiet = false } = {}) =>
  new Promise((resolve) => {
    const t0 = Date.now();
    log({ step: name, k: 'start', cmd: [file, ...args].join(' ').slice(0, 300) });
    const env = file === 'agent-device' ? process.env : plainEnv;
    const child = spawn(file, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', (c) => (stdout += c));
    for (const s of [child.stdout, child.stderr])
      s.on('data', (c) => quiet || log({ step: name, k: 'out', text: String(c).slice(0, 260) }));
    const timer = setTimeout(() => child.kill('SIGKILL'), 20 * 60_000);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      log({ step: name, k: 'end', rc: code ?? signal, ms: Date.now() - t0 });
      resolve({ code, stdout });
    });
  });
const target = process.env.MEASURE_UDID ? ['--udid', process.env.MEASURE_UDID] : [];
const app = 'com.apple.Preferences';
const open = ['open', app, '--platform', 'ios', ...target];
for (let i = 1; i <= 3; i++) {
  if ((await step(`cold-open-${i}`, 'agent-device', open)).code !== 0) continue;
  if ((await step(`cold-screenshot-${i}`, 'agent-device', ['screenshot', `${dir}/cold.png`])).code === 0) break;
}
log({ mark: 'first-use-done' });
const deadline = Date.now() + Number(process.env.MEASURE_IDLE_WAIT_MS ?? 15 * 60_000);
while (!fs.existsSync(`${dir}/idle`) && Date.now() < deadline) await sleep(2000);
log({ mark: 'idle', reached: fs.existsSync(`${dir}/idle`) });
const list = await step('idle-device-list', 'xcrun', ['simctl', 'list', 'devices', '-j'], { quiet: true });
await step('idle-devicectl-list', 'xcrun', ['devicectl', 'list', 'devices', '--json-output', `${dir}/devicectl.json`], { quiet: true });
const devices = Object.entries(JSON.parse(list.stdout).devices).flatMap(([r, ds]) => ds.map((d) => ({ ...d, r })));
const booted = devices.find((d) => d.state === 'Booted' && (!process.env.MEASURE_UDID || d.udid === process.env.MEASURE_UDID));
if (booted && process.env.MEASURE_DESTRUCTIVE === '1') {
  await step('idle-bootstatus', 'xcrun', ['simctl', 'bootstatus', booted.udid, '-b'], { quiet: true });
  await step('idle-terminate', 'xcrun', ['simctl', 'terminate', booted.udid, app]);
  await step('idle-launch', 'xcrun', ['simctl', 'launch', booted.udid, app]);
  await step('idle-simctl-screenshot', 'xcrun', ['simctl', 'io', booted.udid, 'screenshot', `${dir}/idle.png`]);
}
await step('idle-xcodebuild-version', 'xcodebuild', ['-version']);
await step('idle-close', 'agent-device', ['close']);
await step('idle-daemon-stop', 'agent-device', ['daemon', 'stop', '--clean']);
await step('idle-open', 'agent-device', open);
await step('idle-screenshot', 'agent-device', ['screenshot', `${dir}/idle2.png`]);
await step('idle-snapshot', 'agent-device', ['snapshot', '-i']);
await step('idle-press-back', 'agent-device', ['find', 'General', 'click']);
if (process.env.MEASURE_DESTRUCTIVE === '1') {
  const spawns = fs.readdirSync(dir).filter((f) => f.startsWith('proc-')).flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n')).filter((l) => l.includes('build-for-testing'));
  if (spawns[0]) {
    const args = JSON.parse(spawns[0]).args;
    const derived = args[args.indexOf('-derivedDataPath') + 1];
    await step('idle-runner-build', args[0], args.slice(1).map((a) => a.replaceAll(derived, `${dir}/../idle-derived`)), { quiet: true });
  }
  const other = devices.find((d) => d.r === booted?.r && d.udid !== booted.udid && d.name.startsWith('iPhone'));
  if (booted) await step('idle-shutdown', 'xcrun', ['simctl', 'shutdown', booted.udid]);
  if (other) {
    await step('idle-first-boot-of-another-iphone', 'xcrun', ['simctl', 'boot', other.udid]);
    await step('idle-first-bootstatus-of-another-iphone', 'xcrun', ['simctl', 'bootstatus', other.udid, '-b']);
  }
}
log({ mark: 'done' });
