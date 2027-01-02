import { expect, test } from 'vitest';
import { parseReplayScriptDetailed } from '../script.ts';

test.each([
  ['fill id=pin "136849', 'Invalid replay script line 3 (fill): unclosed double quote.'],
  ['type"my "136849', 'Invalid replay script line 3 (type): unclosed double quote.'],
  [String.raw`type "136849\s"`, 'Invalid replay script line 3 (type): invalid quoted value.'],
])('the parser error for %s names only the line and the command', (line, message) => {
  expect(() => parseReplayScriptDetailed(`click @e1\n\n${line}`)).toThrowError(
    expect.objectContaining({ code: 'INVALID_ARGS', message }),
  );
});
