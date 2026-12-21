import { describe, expect, test } from 'vitest';
import type { CliFlags } from '@agent-device/contracts/command';
import { debugCliReader, debugCommandFacet, debugCommandMetadata } from './index.ts';

describe('debugging command interface', () => {
  test('owns debug public metadata', () => {
    expect(debugCommandMetadata.name).toBe('debug');
    expect(debugCommandFacet.definition.name).toBe('debug');
  });

  test('reads debug symbols crash artifact inputs', () => {
    expect(
      debugCliReader(['symbols'], {
        artifact: 'crash.ips',
        dsym: 'Demo.app.dSYM',
        out: 'crash-symbolicated.ips',
      } as CliFlags),
    ).toEqual({
      action: 'symbols',
      artifact: 'crash.ips',
      dsym: 'Demo.app.dSYM',
      searchPath: undefined,
      out: 'crash-symbolicated.ips',
    });
  });

  test('reads debug crashes inputs', () => {
    expect(
      debugCliReader(['crashes'], {
        udid: 'DEVICE-1',
        match: 'DemoApp',
        includeJetsam: true,
        since: '2026-12-20T00:00:00Z',
        limit: 5,
        out: './crashes',
      } as CliFlags),
    ).toEqual({
      action: 'crashes',
      udid: 'DEVICE-1',
      match: 'DemoApp',
      includeJetsam: true,
      since: '2026-12-20T00:00:00Z',
      limit: 5,
      out: './crashes',
    });
  });

  test('rejects unsupported debug actions', () => {
    expect(() => debugCliReader(['live'], {} as CliFlags)).toThrow(
      expect.objectContaining({
        code: 'INVALID_ARGS',
        message: expect.stringContaining('debug supports only symbols and crashes'),
      }),
    );
  });
});
