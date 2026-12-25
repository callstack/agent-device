import { expect, test } from 'vitest';
import {
  FIND_LOCATORS,
  parseFindArgs,
  UNSUPPORTED_FIND_ACTION_HINT,
} from '@agent-device/selectors';
import { AppError } from '@agent-device/kernel/errors';
import type { CliFlags } from '@agent-device/contracts/command';
import type { FindOptions } from '@agent-device/contracts/client';
import { selectorCliReaders, selectorDaemonWriters } from './selectors.ts';

const BASE_FLAGS: CliFlags = { json: false, help: false, version: false };

// #1597: this CLI reader has its own "Unsupported find action" throw site,
// separate from packages/selectors/src/internal/find.ts's raw-positional
// parser (the daemon-side path). Both must carry the same recovery hint —
// this pins the reader actually reachable from `agent-device find <text>
// longpress` on the terminal.
test('find CLI reader attaches the supported-actions hint on an unsupported action', () => {
  try {
    selectorCliReaders.find(['text', 'Follow', 'longpress'], BASE_FLAGS);
    expect.unreachable('find CLI reader should have thrown for an unsupported action');
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    const appError = error as AppError;
    expect(appError.code).toBe('INVALID_ARGS');
    expect(appError.message).toBe('Unsupported find action: longpress');
    expect(appError.details?.hint).toBe(UNSUPPORTED_FIND_ACTION_HINT);
  }
});

// #1625: press/tap are the same action as click everywhere else in the CLI,
// so the reader accepts them as aliases; list is the read-only inspection
// action the recovery hint points at.
test('find CLI reader accepts press/tap aliases and the list action', () => {
  expect(selectorCliReaders.find(['text', 'Follow', 'press'], BASE_FLAGS)).toMatchObject({
    action: 'click',
  });
  expect(selectorCliReaders.find(['Follow', 'tap'], BASE_FLAGS)).toMatchObject({
    action: 'click',
  });
  expect(selectorCliReaders.find(['text', 'Settings', 'list'], BASE_FLAGS)).toMatchObject({
    action: 'list',
  });
});

// #5973: a typed find with an absent or 'any' locator must never shift a query matching a locator
// word ('text', 'label', 'value', 'role', 'id', 'any') into the locator slot.
test('typed find round-trips every action when query equals a locator word (#5973)', () => {
  type OmitFromUnion<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
  const cases: Array<{
    options: OmitFromUnion<FindOptions, 'query' | 'locator'>;
    expected: { action: string; value?: string; timeoutMs?: number };
  }> = [
    { options: {}, expected: { action: 'click' } },
    { options: { action: 'click' }, expected: { action: 'click' } },
    { options: { action: 'focus' }, expected: { action: 'focus' } },
    { options: { action: 'exists' }, expected: { action: 'exists' } },
    { options: { action: 'list' }, expected: { action: 'list' } },
    { options: { action: 'getText' }, expected: { action: 'get_text' } },
    { options: { action: 'getAttrs' }, expected: { action: 'get_attrs' } },
    { options: { action: 'wait' }, expected: { action: 'wait', timeoutMs: undefined } },
    { options: { action: 'wait', timeoutMs: 250 }, expected: { action: 'wait', timeoutMs: 250 } },
    { options: { action: 'fill', value: 'hello' }, expected: { action: 'fill', value: 'hello' } },
    { options: { action: 'type', value: 'world' }, expected: { action: 'type', value: 'world' } },
  ];

  for (const query of FIND_LOCATORS) {
    for (const locator of [undefined, 'any'] as const) {
      for (const { options, expected } of cases) {
        const input = { ...options, query, ...(locator ? { locator } : {}) } as FindOptions;
        const req = selectorDaemonWriters.find(input);
        const parsed = parseFindArgs(req.positionals ?? []);
        expect(parsed).toEqual({
          locator: 'any',
          query,
          ...expected,
        });
      }
    }
  }
});

test('CLI find keeps explicit locator meaning and normal typed queries stay unchanged (#5973)', () => {
  expect(selectorCliReaders.find(['label', 'Save'], BASE_FLAGS)).toMatchObject({
    locator: 'label',
    query: 'Save',
  });
  expect(selectorDaemonWriters.find({ locator: 'label', query: 'Save' }).positionals).toEqual([
    'label',
    'Save',
  ]);
  expect(selectorDaemonWriters.find({ query: 'Save', action: 'list' }).positionals).toEqual([
    'Save',
    'list',
  ]);
  expect(selectorDaemonWriters.find({ query: 'any', action: 'list' }).positionals).toEqual([
    'any',
    'list',
  ]);
  expect(selectorDaemonWriters.find({ query: 'label', action: 'list' }).positionals).toEqual([
    'any',
    'label',
    'list',
  ]);
});
