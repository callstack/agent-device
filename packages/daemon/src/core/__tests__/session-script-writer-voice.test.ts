import { test, expect } from 'vitest';
import fs from 'node:fs';
import { SessionScriptWriter } from '../session-script-writer.ts';
import { recordActionEntry } from '../session-action-recorder.ts';
import { makeAuthoringSession } from '../../__tests__/support/session-factories.ts';
import { parseReplayScriptDetailed } from '@agent-device/ad-script';
import { createLiveTestHostEnvironment, mkdtempForTestSync } from '@agent-device/test-kit';

test('recording an open and mic play keeps the opt-in and original file path', () => {
  const hostCwd = createLiveTestHostEnvironment().cwd;
  const writer = new SessionScriptWriter(mkdtempForTestSync('voice-script-'), hostCwd);
  const session = makeAuthoringSession('default');
  recordActionEntry(
    session,
    { command: 'open', positionals: ['Demo'], flags: { voice: true } },
    hostCwd,
  );
  recordActionEntry(
    session,
    { command: 'mic', positionals: ['play', 'fixtures/my clip.aiff'], flags: {} },
    hostCwd,
  );
  recordActionEntry(session, { command: 'open', positionals: ['Other'], flags: {} }, hostCwd);
  const result = writer.write(session);
  if (!result.written) throw new Error('expected the script to be written');
  const script = fs.readFileSync(result.path, 'utf8');
  const parsed = parseReplayScriptDetailed(script);
  expect(script).toContain('open "Demo" --voice');
  expect(parsed.actions[0]?.flags.voice).toBe(true);
  expect(parsed.actions[1]).toMatchObject({
    command: 'mic',
    positionals: ['play', 'fixtures/my clip.aiff'],
  });
  expect(parsed.actions[2]!.flags.voice).toBeUndefined();
});
