import { afterEach, expect, test, vi } from 'vitest';
import { writeCliOutput } from './shared.ts';

afterEach(() => {
  vi.restoreAllMocks();
});

test('status lines on stderr end their line, so stdout text starts on its own line', async () => {
  const written: string[] = [];
  const capture = (stream: string) => (chunk: string | Uint8Array) => {
    written.push(`${stream}:${String(chunk)}`);
    return true;
  };
  vi.spyOn(process.stderr, 'write').mockImplementation(capture('stderr'));
  vi.spyOn(process.stdout, 'write').mockImplementation(capture('stdout'));
  await writeCliOutput({}, { data: {}, text: '/tmp/app.log', stderr: 'active=true\nstarted=true' });
  await writeCliOutput({}, { data: {}, text: 'line', stderr: 'limit=5\n' });
  expect(written).toEqual([
    'stderr:active=true\nstarted=true\n',
    'stdout:/tmp/app.log\n',
    'stderr:limit=5\n',
    'stdout:line\n',
  ]);
});
