import { expect, test } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import {
  REPLAY_SCRIPT_SOURCE_BUNDLE_MAX_BYTES as CLIENT_SOURCE_MAX_BYTES,
  REPLAY_SCRIPT_SOURCE_MAX_BUNDLES as CLIENT_SOURCE_MAX_BUNDLES,
  REPLAY_SCRIPT_SOURCE_MAX_FILES as CLIENT_SOURCE_MAX_FILES,
} from '../../script-source-bundle.ts';
import {
  assertReplayScriptSourcesWithinLimit,
  readReplayScriptSourceFile,
  REPLAY_SCRIPT_SOURCE_BUNDLE_MAX_BYTES,
  REPLAY_SCRIPT_SOURCE_MAX_BUNDLES,
  REPLAY_SCRIPT_SOURCE_MAX_FILES,
} from '../script-source.ts';

test('client and daemon enforce the same replay source ceilings', () => {
  expect(REPLAY_SCRIPT_SOURCE_BUNDLE_MAX_BYTES).toBe(CLIENT_SOURCE_MAX_BYTES);
  expect(REPLAY_SCRIPT_SOURCE_MAX_BUNDLES).toBe(CLIENT_SOURCE_MAX_BUNDLES);
  expect(REPLAY_SCRIPT_SOURCE_MAX_FILES).toBe(CLIENT_SOURCE_MAX_FILES);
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

test('a remote test request cannot hide oversized sources across bundles', () => {
  const half = 'x'.repeat(REPLAY_SCRIPT_SOURCE_BUNDLE_MAX_BYTES / 2);
  const source = { entry: 'flow.ad', files: { 'flow.ad': half } };
  expect(() =>
    assertReplayScriptSourcesWithinLimit({ replayScriptSources: [source, source] }),
  ).not.toThrow();
  expect(() =>
    assertReplayScriptSourcesWithinLimit({
      replayScriptSources: [source, { entry: 'extra.ad', files: { 'extra.ad': 'x' } }, source],
    }),
  ).toThrow(
    expect.objectContaining({
      code: 'INVALID_ARGS',
      details: expect.objectContaining({
        limitBytes: REPLAY_SCRIPT_SOURCE_BUNDLE_MAX_BYTES,
        totalBytes: REPLAY_SCRIPT_SOURCE_BUNDLE_MAX_BYTES + 1,
      }),
    }),
  );
});

test('an oversized replay source path reports the path byte limit', () => {
  const entry = 'flow.ad';
  const longPath = 'x'.repeat(64 * 1024);
  expect(() =>
    assertReplayScriptSourcesWithinLimit({
      replayScriptSource: { entry, files: { [entry]: 'x', [longPath]: 'x' } },
    }),
  ).toThrow(
    expect.objectContaining({
      code: 'INVALID_ARGS',
      details: expect.objectContaining({
        limitBytes: 64 * 1024,
        totalBytes: 64 * 1024 + 2 * entry.length,
      }),
    }),
  );
});

test('empty replay source names are refused before suite discovery', () => {
  expect(() =>
    assertReplayScriptSourcesWithinLimit({ replayScriptSource: { entry: '', files: { '': '' } } }),
  ).toThrow(expect.objectContaining({ code: 'INVALID_ARGS' }));
  expect(() =>
    assertReplayScriptSourcesWithinLimit({
      replayScriptSource: { entry: 'flow.ad', files: { '': '', 'flow.ad': '' } },
    }),
  ).toThrow(expect.objectContaining({ code: 'INVALID_ARGS' }));
});

test('an empty source list reaches suite discovery for the no-tests-matched result', () => {
  expect(() => assertReplayScriptSourcesWithinLimit({ replayScriptSources: [] })).not.toThrow();
});

test('empty replay source text cannot evade bundle or file counts', () => {
  const source = { entry: 'flow.ad', files: { 'flow.ad': '' } };
  expect(() =>
    assertReplayScriptSourcesWithinLimit({ replayScriptSources: Array(256).fill(source) }),
  ).not.toThrow();
  expect(() =>
    assertReplayScriptSourcesWithinLimit({ replayScriptSources: Array(257).fill(source) }),
  ).toThrow(
    expect.objectContaining({
      code: 'INVALID_ARGS',
      details: expect.objectContaining({
        limitCount: 256,
        totalCount: 257,
        hint: expect.stringContaining('Split the suite'),
      }),
    }),
  );
  const files = Object.fromEntries(
    Array.from({ length: 2_049 }, (_, index) => [`file-${index}`, '']),
  );
  expect(() =>
    assertReplayScriptSourcesWithinLimit({ replayScriptSource: { entry: 'file-0', files } }),
  ).toThrow(
    expect.objectContaining({
      code: 'INVALID_ARGS',
      details: expect.objectContaining({
        limitCount: 2_048,
        totalCount: 2_049,
        hint: expect.stringContaining('Split the suite'),
      }),
    }),
  );
});
