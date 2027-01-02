import { expect, test } from 'vitest';
import { formatReplayReportActionLabel } from '../session-replay-report-action.ts';

test.each([
  [['text', 'Pin', 'get', 'text'], 'find "text" "Pin" "get" "text"'],
  [['Pin', 'fill', '136849'], 'find "Pin" <text>'],
  [['text', 'Pin', '${OP}', '136849'], 'find "text" "Pin" <text>'],
  [['text', 'fill', '136849'], 'find "text" "fill" <text>'],
])('labels find %j without typed text', (positionals, label) => {
  expect(formatReplayReportActionLabel({ command: 'find', positionals })).toBe(label);
});
