// Measurement only: one line per 5 s with load, CPU, CPU seconds per process, disk and memory.
import fs from 'node:fs';
import os from 'node:os';
import { execFile, spawn } from 'node:child_process';
const dir = process.env.MEASURE_DIR;
const out = fs.createWriteStream(`${dir}/host.ndjson`, { flags: 'a' });
const run = (f, a) => new Promise((r) => execFile(f, a, { maxBuffer: 1 << 26 }, (_e, so) => r(so || '')));
let disk = '';
spawn('iostat', ['-d', '-w', '5']).stdout.on('data', (c) => (disk = String(c).trim().split('\n').at(-1)));
const seconds = (t) => t.split(/[-:]/).reduce((a, p) => a * 60 + Number(p), 0);
const cpuTotals = () => os.cpus().reduce((a, c) => ({ user: a.user + c.times.user + c.times.nice, sys: a.sys + c.times.sys, idle: a.idle + c.times.idle }), { user: 0, sys: 0, idle: 0 });
let last = new Map();
let lastCpu = cpuTotals();
let quiet = 0;
const sample = async () => {
  const t = Date.now();
  const [ps, sysctl, vm] = await Promise.all([
    run('ps', ['-Axo', 'pid=,ppid=,time=,comm=']),
    run('sysctl', ['-n', 'kern.memorystatus_vm_pressure_level', 'vm.page_free_count', 'vm.swapusage']),
    run('vm_stat', []),
  ]);
  const now = new Map();
  const busy = [];
  let count = 0;
  for (const line of ps.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+([\d:.-]+)\s+(.*)$/.exec(line);
    if (!m) continue;
    count++;
    const s = seconds(m[3]);
    now.set(m[1], s);
    const d = s - (last.get(m[1]) ?? 0);
    if (d >= 0.05 && last.size) busy.push([Number(d.toFixed(2)), Number(m[1]), Number(m[2]), m[4]]);
  }
  last = now;
  const cpu = cpuTotals();
  const total = cpu.user + cpu.sys + cpu.idle - lastCpu.user - lastCpu.sys - lastCpu.idle || 1;
  const pct = (k) => Math.round((100 * (cpu[k] - lastCpu[k])) / total);
  const rec = { t, took: Date.now() - t, load: os.loadavg().map((l) => Number(l.toFixed(1))), user: pct('user'), sys: pct('sys'), idle: pct('idle'), procs: count, disk, mem: sysctl.trim().split('\n'), vm: Object.fromEntries([...vm.matchAll(/^(Pageouts|Swapouts|Pages occupied by compressor|"Translation faults"):\s+(\d+)/gm)].map((m) => [m[1], Number(m[2])])), busy: busy.sort((a, b) => b[0] - a[0]).slice(0, 60) };
  lastCpu = cpu;
  const logs = await run('sh', ['-c', `wc -c ${dir}/../state/sessions/*/runner.log 2>/dev/null | head -1`]);
  rec.runnerLog = Number(logs.trim().split(/\s+/)[0]) || 0;
  out.write(`${JSON.stringify(rec)}\n`);
  quiet = rec.idle >= 70 ? quiet + 1 : 0;
  if (quiet >= 6) fs.writeFileSync(`${dir}/idle`, String(t));
  else if (fs.existsSync(`${dir}/idle`)) fs.rmSync(`${dir}/idle`);
};
for (;;) {
  const t0 = Date.now();
  await sample();
  await new Promise((r) => setTimeout(r, Math.max(500, 5000 - (Date.now() - t0))));
}
