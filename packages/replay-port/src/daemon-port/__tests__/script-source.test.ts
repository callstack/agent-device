import { expect, test } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import { readReplayScriptSourceFile } from '../script-source.ts';
import {
  assertReplayRequestScriptSources,
  REPLAY_SCRIPT_SOURCE_BUNDLE_MAX_BYTES,
} from '../../script-source-bundle.ts';

test('a path the bundle does not own is missing, even when the prototype names it', () => {
  const bundle = { entry: '/flows/login.ad', files: { '/flows/login.ad': 'back\n' } };
  for (const inherited of ['__proto__', 'constructor', 'toString']) {
    expect(() => readReplayScriptSourceFile(bundle, inherited)).toThrow(AppError);
  }
});

test('a suite may carry bundles whose total is over the per-bundle limit', () => {
  const script = 'a'.repeat(REPLAY_SCRIPT_SOURCE_BUNDLE_MAX_BYTES - 1024);
  const bundle = (entry: string) => ({ entry, files: { [entry]: script } });
  expect(() =>
    assertReplayRequestScriptSources({
      replayScriptSources: [bundle('/flows/a.ad'), bundle('/flows/b.ad')],
    }),
  ).not.toThrow();
  expect(() =>
    assertReplayRequestScriptSources({
      replayScriptSource: { entry: '/flows/c.ad', files: { '/flows/c.ad': `${script}${script}` } },
    }),
  ).toThrow(/over the 2097152-byte limit/);
  expect(() =>
    assertReplayRequestScriptSources({
      replayScriptSources: [{ entry: '/flows/d.ad', files: { '/flows/d.ad': 1 } }],
    }),
  ).toThrow(AppError);
});

test('reading a file the bundle does not carry names the file and the entry', () => {
  const bundle = { entry: '/flows/login.yaml', files: { '/flows/login.yaml': '---\n- back\n' } };

  try {
    readReplayScriptSourceFile(bundle, '/flows/missing.yaml');
    expect.unreachable('expected a missing bundled source to throw');
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe('INVALID_ARGS');
    expect((error as AppError).message).toContain('/flows/missing.yaml');
    expect((error as AppError).details).toMatchObject({ entry: '/flows/login.yaml' });
  }
});
