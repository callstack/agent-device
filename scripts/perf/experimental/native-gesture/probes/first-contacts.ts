import { spawn } from 'node:child_process';
import { connect, disconnect, place, quiet, UDID } from '/Users/michal/.t3/worktrees/agent-device/t3-3c29b09c-5df6f2f803ae9f6c/scripts/perf/experimental/native-gesture/fixture.ts';
function send(plan: object, after?: { ms: number; how: 'eof' | 'SIGTERM' | 'SIGKILL' }) {
  const child = spawn('xcrun', ['simctl', 'spawn', UDID, '/private/tmp/ad-native-gesture.Yaw88g/build/simulator-input'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const t = performance.now(); let out = ''; let err = '';
  child.stdout.on('data', (c) => (out += c)); child.stderr.on('data', (c) => (err += c));
  child.stdin.write(JSON.stringify(plan) + '\n');
  if (after) setTimeout(() => after.how === 'eof' ? child.stdin.end() : child.kill(after.how), after.ms);
  return new Promise<string>((r) => child.on('close', (code, sig) => r(`${(performance.now() - t).toFixed(0)}ms code=${code} sig=${sig} ${out.trim()} ${err.trim()}`)));
}
const show = (events: any[]) => events.filter((e) => ['touch', 'row', 'settled', 'freeze', 'action'].includes(e.event)).map((e) => `${e.event}${e.phase ? ':' + e.phase : ''}${e.row !== undefined ? ':' + e.row : ''} y=${e.y ?? ''} moves=${e.moves ?? ''} off=${e.offset ?? ''} tapRow=${e.tapRow ?? ''}`).join(' | ');
console.log('pid', await connect());
const scroll = { points: [[210, 730, 0], [210, 136, 250]], settled: true };
const trials: [string, object, any?][] = [
  ['tap', { points: [[210, 480, 0], [210, 480, 50]], settled: false }],
  ['scroll', scroll],
  ['scroll frozen midway', scroll],
  ['slow drag, eof', { points: [[210, 700, 0], [210, 400, 1500]], settled: false }, { ms: 900, how: 'eof' }],
  ['slow drag, SIGTERM', { points: [[210, 700, 0], [210, 400, 1500]], settled: false }, { ms: 900, how: 'SIGTERM' }],
  ['slow drag, SIGKILL', { points: [[210, 700, 0], [210, 400, 1500]], settled: false }, { ms: 900, how: 'SIGKILL' }],
  ['bad plan', { points: [[210, 700, 0], [210, 3000, 400]], settled: false }],
];
for (const [name, plan, after] of trials) {
  await place({ screen: 'list', offset: 5800, ...(name.includes('frozen') ? { freezeMs: 400, freezeOn: 'time', freezeAfterMs: 150 } : {}) });
  console.log('##', name, await send(plan, after));
  console.log('   app:', show(await quiet(300, 4000)));
}
disconnect(); process.exit(0);
