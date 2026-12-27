import { test, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { SessionScriptWriter } from '../session-script-writer.ts';
import { recordActionEntry } from '../session-action-recorder.ts';
import { makeAuthoringSession } from '../../__tests__/support/session-factories.ts';
import { parseReplayScriptDetailed } from '@agent-device/ad-script';
import { createLiveTestHostEnvironment, mkdtempForTestSync } from '@agent-device/test-kit';

const hostCwd = createLiveTestHostEnvironment().cwd;

// #4685: `--first`/`--last` resolved an ambiguous find at record time, so the replayed step must
// carry the same choice, or it refuses with AMBIGUOUS_MATCH where the recording did not.
test.each([
  ['findFirst', '--first'],
  ['findLast', '--last'],
] as const)(
  'write() carries a recorded find get text %s through to the script and back',
  (key, token) => {
    const root = mkdtempForTestSync('agent-device-script-writer-find-position-');
    const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
    const session = makeAuthoringSession('default');
    recordActionEntry(
      session,
      {
        command: 'find',
        positionals: ['dup', 'get', 'text'],
        flags: { [key]: true },
        result: { text: 'dup' },
      },
      hostCwd,
    );

    const result = writer.write(session);
    if (!result.written) throw new Error('expected the script to be written');
    const script = fs.readFileSync(result.path, 'utf8');
    expect(script).toContain(`find "dup" "get" "text" ${token}`);
    const parsed = parseReplayScriptDetailed(script);
    expect(parsed.actions[0]?.command).toBe('find');
    expect(parsed.actions[0]?.positionals).toEqual(['dup', 'get', 'text']);
    expect(parsed.actions[0]?.flags[key]).toBe(true);
  },
);
