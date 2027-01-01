import { expect, test } from 'vitest';
import type { SessionAction } from '@agent-device/contracts/session';
import { formatPortableActionLine } from '../script-formatting.ts';
import { parseReplayScriptDetailed } from '../script.ts';

test.each(['ios', 'android', 'harmonyos'] as const)(
  '%s runtime survives open and runtime set script roundtrips',
  (platform) => {
    const runtime = { platform, metroHost: 'localhost', metroPort: 8081 };
    const actions: SessionAction[] = [
      { ts: 0, command: 'runtime', positionals: ['set'], flags: runtime },
      { ts: 1, command: 'open', positionals: ['Demo'], flags: {}, runtime },
    ];
    const script = actions.map((action) => formatPortableActionLine(action)).join('\n');
    const parsed = parseReplayScriptDetailed(script);
    expect(parsed.actions[0]?.flags).toMatchObject(runtime);
    expect(parsed.actions[1]?.runtime).toMatchObject(runtime);
  },
);

test.each([
  ['f', { modifiers: 'command' }],
  ['z', { modifiers: 'command,shift' }],
  ['escape', {}],
] as const)('keyboard press %s keeps modifiers separate from the key on replay', (key, flags) => {
  const positionals = ['press', key];
  const line = formatPortableActionLine({ ts: 0, command: 'keyboard', positionals, flags });
  const { actions } = parseReplayScriptDetailed(line);
  expect(actions).toMatchObject([{ command: 'keyboard', positionals, flags }]);
});

test('a saved type step keeps a literal delay flag and number alongside the real delay', () => {
  const positionals = ['notes', '--delay-ms', '50'];
  const flags = { delayMs: 5 };
  const line = formatPortableActionLine({ ts: 0, command: 'type', positionals, flags });
  const [action] = parseReplayScriptDetailed(line).actions;
  expect(action?.positionals).toStrictEqual(positionals);
  expect(action?.flags).toStrictEqual(flags);
});

test('a quoted fill label cannot consume the numeric field value as a delay', () => {
  const [action] = parseReplayScriptDetailed("fill @e2 '--delay-ms' 42").actions;
  expect(action?.positionals).toStrictEqual(['@e2', '42']);
  expect(action?.result?.refLabel).toBe('--delay-ms');
  expect(action?.flags).toStrictEqual({});
});

test('a quoted press label cannot turn a single press into a double tap', () => {
  const [action] = parseReplayScriptDetailed('press @e1 "--double-tap"').actions;
  expect(action?.positionals).toStrictEqual(['@e1']);
  expect(action?.result?.refLabel).toBe('--double-tap');
  expect(action?.flags).toStrictEqual({});
});
