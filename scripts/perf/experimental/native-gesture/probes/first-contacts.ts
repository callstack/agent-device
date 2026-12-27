/**
 * Live safety checks of the helper, judged by the fixture's own reports. Not run since the supervisor was added.
 * HELPER=<binary from build-native.sh> node --experimental-strip-types first-contacts.ts
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { connect, disconnect, place, quiet, UDID } from '../fixture.ts';

type End = Readonly<{ ms: number; how: 'eof' | NodeJS.Signals }>;
type Case = Readonly<{ name: string; plan: object; end?: End; screen?: object; allowed: string[] }>;
const binary = process.env.HELPER ?? assert.fail('HELPER is required');

function send(plan: object, end?: End): Promise<string> {
  const child = spawn('xcrun', ['simctl', 'spawn', UDID, binary], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stdin.on('error', () => {});
  child.stdin.write(`${JSON.stringify(plan)}\n`);
  if (end) {
    setTimeout(() => (end.how === 'eof' ? child.stdin.end() : child.kill(end.how)), end.ms);
  }
  return new Promise((resolve) => child.on('close', () => resolve(output.trim())));
}

const expectedPid = await connect();
const tap = {
  expectedPid,
  points: [
    [210, 480, 0],
    [210, 480, 50],
  ],
  settled: false,
};
const scroll = {
  expectedPid,
  points: [
    [210, 730, 0],
    [210, 136, 250],
  ],
  settled: true,
};
const drag = {
  expectedPid,
  points: [
    [210, 700, 0],
    [210, 400, 1500],
  ],
  settled: false,
};
const cases: Case[] = [
  { name: 'tap', plan: tap, allowed: ['up'] },
  { name: 'settled scroll', plan: scroll, allowed: ['up'] },
  {
    name: 'settled scroll, frozen',
    plan: scroll,
    screen: { freezeMs: 400, freezeOn: 'time', freezeAfterMs: 150 },
    allowed: ['up'],
  },
  { name: 'another process expected', plan: { ...tap, expectedPid: 1 }, allowed: [] },
  // The kill can come before the touch-down. A touch that did go down must have ended.
  ...(['eof', 'SIGTERM', 'SIGKILL'] as const).map((how) => ({
    name: `drag, ${how}`,
    plan: drag,
    end: { ms: 1200, how },
    allowed: ['cancel', 'up'],
  })),
];
let failures = 0;
for (const { name, plan, end, screen, allowed } of cases) {
  await place({ screen: 'list', offset: 5800, ...screen });
  const report = await send(plan, end);
  const phases = (await quiet(400, 4000))
    .filter((event) => event.event === 'touch')
    .map((event) => event.phase);
  const isSafe =
    phases.length === 0
      ? !end || report !== ''
      : phases.length === 2 && allowed.includes(String(phases[1]));
  const isDone = end !== undefined || phases.length === (allowed.length ? 2 : 0);
  if (!isSafe || !isDone) failures++;
  console.log(isSafe && isDone ? 'ok  ' : 'FAIL', name, phases.join(' > ') || 'no touch', report);
}
disconnect();
process.exit(failures ? 1 : 0);
