/**
 * The fixture's side of the harness: it polls for what to show and reports what happened to it.
 * Every report must come from the one fixture process that the run started with.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import http from 'node:http';
import { setTimeout as pause } from 'node:timers/promises';
import { promisify } from 'node:util';

export const BUNDLE_ID = 'dev.agentdevice.native-gesture-fixture';
/** The only simulator this experiment may touch. */
export const UDID = '1B89356B-961C-4993-B0BE-4C0F3917D995';
/** One report of the app. `time` is epoch milliseconds, `stamp` the clock of the touch timestamps. */
export type AppEvent = { event: string; time: number; pid: number } & Record<string, unknown>;

/** Ends the run: later trials would prove nothing. */
export class IdentityError extends Error {}

const execute = promisify(execFile);
const received: AppEvent[] = [];
let lastEventAt = 0;
let expectedPid = 0;
let stranger: number | undefined;
let control: Record<string, unknown> = { serial: 0 };
let serial = Date.now() % 1e9;
const waiting = new Set<() => void>();

const server = http.createServer((request, response) => {
  if (request.method === 'POST') {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      const event = JSON.parse(body) as AppEvent;
      if (expectedPid && event.pid !== expectedPid) stranger ??= event.pid;
      received.push(event);
      lastEventAt = Date.now();
      response.end();
    });
    return;
  }
  const after = Number(new URL(request.url ?? '/', 'http://127.0.0.1').searchParams.get('after'));
  const answer = () => {
    clearTimeout(timer);
    waiting.delete(answer);
    const isNew = Number(control.serial) > after;
    response.writeHead(isNew ? 200 : 204).end(isNew ? JSON.stringify(control) : undefined);
  };
  const timer = setTimeout(answer, 1500);
  if (Number(control.serial) > after) answer();
  else waiting.add(answer);
});

export async function connect(): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(48747, '127.0.0.1', resolve);
  });
  const { stdout } = await execute('xcrun', ['simctl', 'spawn', UDID, 'launchctl', 'list']);
  assert(!/xctrunner/.test(stdout), 'an XCTest runner is on the simulator');
  const line = stdout.split('\n').find((row) => row.includes(`UIKitApplication:${BUNDLE_ID}[`));
  expectedPid = Number(line?.split('\t')[0]);
  if (!(expectedPid > 0)) throw new IdentityError(`${BUNDLE_ID} does not run`);
  return expectedPid;
}

export function disconnect(): void {
  server.closeAllConnections();
  server.close();
}

export function assertSameProcess(): void {
  if (stranger !== undefined) {
    throw new IdentityError(`a report came from process ${stranger}, not ${expectedPid}`);
  }
}

/** Shows a screen from scratch and waits until the app reports it and is at rest. */
export async function place(next: Record<string, unknown>): Promise<AppEvent> {
  serial++;
  control = { ...next, serial };
  for (const answer of [...waiting]) answer();
  const deadline = Date.now() + 15_000;
  for (;;) {
    const ready = received.find((event) => event.event === 'ready' && event.serial === serial);
    assertSameProcess();
    if (ready) {
      await quiet(250, 5000);
      return ready;
    }
    if (Date.now() > deadline) throw new IdentityError(`the fixture did not show ${next.screen}`);
    await pause(10);
  }
}

/** The app reported that a list moves or that a finger is down, and not yet that it ended. */
function isBusy(): boolean {
  const last = (...names: string[]) =>
    received.filter((event) => names.includes(event.event)).at(-1);
  return last('moving', 'settled')?.event === 'moving' || last('touch')?.phase === 'down';
}

/** Waits until nothing moves and the app was silent for a while. Takes what it reported. */
export async function quiet(forMs: number, limitMs: number): Promise<AppEvent[]> {
  const started = Date.now();
  while (
    (isBusy() || Date.now() - Math.max(lastEventAt, started) < forMs) &&
    Date.now() - started < limitMs
  ) {
    await pause(10);
  }
  assertSameProcess();
  return received.splice(0);
}
