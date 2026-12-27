import { expect, test, vi } from 'vitest';
import type { OpenApplicationInput } from '@agent-device/contracts/application-lifecycle-runtime';
import { controlFailure } from './control.fixtures.ts';
import { requestedLink, startLink } from './links.ts';

const name = 'dev.example';
const opened = `Starting: Intent { }\nStatus: ok\nActivity: ${name}/.LinkActivity\nComplete\n`;

async function open(link: string, reply: unknown = opened) {
  const control = vi.fn(async (_line: string) => {
    if (typeof reply !== 'string') throw reply;
    return Buffer.from(reply);
  });
  const failure = await startLink(control, name, link, new AbortController().signal).then(
    () => undefined,
    (error: unknown) => error,
  );
  return { failure, lines: control.mock.calls.map(([line]) => line) };
}

test.each(['teta://item?a=1&b="2"', 'https://example.com/a?q=%20#top', 'mailto:a@example.com'])(
  'link %s always names the package, so APKSim cannot pass it to the Mac',
  async (link) => {
    const { failure, lines } = await open(link);
    expect(failure).toBeUndefined();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^am \[/);
    expect(JSON.parse(lines[0]!.slice(3))).toEqual([
      'start',
      '-W',
      '-a',
      'android.intent.action.VIEW',
      '-d',
      link,
      '-p',
      name,
    ]);
  },
);

test.skipIf(process.platform === 'win32')(
  'a rejected start fails without repeating the link',
  async () => {
    const { failure } = await open(
      'teta://private-token',
      await controlFailure('ERR no activity\n'),
    );
    expect(failure).toMatchObject({
      code: 'COMMAND_FAILED',
      details: { reason: 'android_apksim_link_not_opened', dispatched: 'unknown' },
    });
    expect(JSON.stringify([String(failure), failure])).not.toContain('private-token');
  },
);

test.each([
  ['a reply without an activity', 'Starting: Intent { }\nStatus: ok\nComplete\n'],
  ['an activity of another package', 'Status: ok\nActivity: dev.example.other/.Main\n'],
])('%s fails without repeating the link', async (_name, reply) => {
  const { failure } = await open('teta://private-token', reply);
  expect(failure).toMatchObject({
    code: 'COMMAND_FAILED',
    details: { reason: 'android_apksim_link_not_opened', dispatched: 'unknown' },
  });
  expect(JSON.stringify([String(failure), failure])).not.toContain('private-token');
});

test.skipIf(process.platform === 'win32')('a transport failure keeps its own error', async () => {
  const lost = await controlFailure('garbled\n');
  expect((await open('teta://item', lost)).failure).toBe(lost);
});

function input(
  positionals: string[],
  overrides: Partial<OpenApplicationInput> = {},
): OpenApplicationInput {
  return {
    target: positionals[0],
    positionals,
    surface: 'app',
    hasExistingSession: false,
    relaunch: false,
    prewarmRunnerBeforeOpen: false,
    enableTestIme: false,
    stateDir: '/state',
    execution: {},
    ...overrides,
  };
}

test('the link comes from the target, the second argument, or the launch URL', () => {
  const runtimeLaunchUrl = 'teta://launch';
  expect(requestedLink(input([name]))).toBeUndefined();
  expect(requestedLink(input(['teta://only']))).toBe('teta://only');
  expect(requestedLink(input([name, 'teta://pair'], { runtimeLaunchUrl }))).toBe('teta://pair');
  expect(requestedLink(input([name], { runtimeLaunchUrl }))).toBe(runtimeLaunchUrl);
});

test.each([
  ['a second argument that is not a URL', input([name, 'item'])],
  ['two URLs', input(['teta://a', 'teta://b'])],
  ['three arguments', input([name, 'teta://a', 'teta://b'])],
  ['an activity override', input([name, 'teta://a'], { execution: { activity: '.Main' } })],
])('%s is refused', (_name, request) => {
  expect(() => requestedLink(request)).toThrow(
    expect.objectContaining({ code: 'INVALID_ARGS', details: { dispatched: 'no' } }),
  );
});
