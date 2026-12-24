import { expect, test } from 'vitest';
import { checkFindArgs } from '@agent-device/selectors';
import { runCliCapture } from './cli-capture.ts';

const invalid = [
  ['label', 'Save', 'click', 'list'],
  ['Save', 'press', 'extra'],
  ['Save', 'tap', 'extra'],
  ['id', 'email', 'focus', 'extra'],
  ['Save', 'list', 'extra'],
  ['Save', 'exists', 'extra'],
  ['text', 'Save', 'get', 'text', 'extra'],
  ['Save', 'get', 'attrs', 'extra'],
  ['Save', 'wait', '500', '1000'],
];

for (const args of invalid) {
  test(`find ${args.join(' ')} refuses extra arguments before dispatch`, async () => {
    const result = await runCliCapture(['find', ...args, '--json']);
    expect(result.calls.map((call) => call.positionals)).toEqual([]);
    expect(JSON.parse(result.stdout)).toMatchObject({ error: { code: 'INVALID_ARGS' } });
  });
  test(`raw find ${args.join(' ')} refuses extra arguments`, () => {
    expect(() => checkFindArgs(args)).toThrow(expect.objectContaining({ code: 'INVALID_ARGS' }));
  });
}

for (const [args, parsed] of [
  [['Save'], { action: 'click' }],
  [['text', 'Save', 'tap'], { locator: 'text', query: 'Save', action: 'click' }],
  [['Save', 'wait'], { action: 'wait', timeoutMs: undefined }],
  [['Save', 'wait', '500'], { action: 'wait', timeoutMs: 500 }],
  [['Save', 'get', 'attrs'], { action: 'get_attrs' }],
  [['email', 'fill', ''], { action: 'fill', value: '' }],
  [['email', 'fill', 'two', 'words'], { action: 'fill', value: 'two words' }],
  [['email', 'type', 'two', 'words'], { action: 'type', value: 'two words' }],
] as const) {
  test(`find ${args.join(' ')} keeps the complete action`, async () => {
    const result = await runCliCapture(['find', ...args, '--json']);
    expect(result.calls).toHaveLength(1);
    expect(checkFindArgs(args)).toMatchObject({ ok: true, parsed });
    expect(checkFindArgs(result.calls[0]?.positionals ?? [])).toMatchObject({ ok: true, parsed });
  });
}
