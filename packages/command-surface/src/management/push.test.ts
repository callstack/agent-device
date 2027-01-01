import type { CommandResult } from '@agent-device/command-registry/command-result';
import type { MediaCommandOptions } from '@agent-device/contracts/client';
import type { CliFlags } from '@agent-device/contracts/command';
import { expect, expectTypeOf, test } from 'vitest';
import type { AgentDeviceCommandClient } from '../client-port.ts';
import { mediaCliReader, mediaDaemonWriter } from './push.ts';

function flags(overrides: Partial<CliFlags> = {}): CliFlags {
  return overrides as CliFlags;
}

test('the typed client exposes media with its closed result', () => {
  expectTypeOf<AgentDeviceCommandClient['media']>().toEqualTypeOf<
    (options: MediaCommandOptions) => Promise<CommandResult<'media'>>
  >();
});

test('media add reads and sends the path as typed', () => {
  const input = mediaCliReader(['add', './my receipt.jpg'], flags({ platform: 'ios' }));
  expect(input).toMatchObject({ platform: 'ios', action: 'add', path: './my receipt.jpg' });
  expect(mediaDaemonWriter(input as Record<string, unknown>)).toMatchObject({
    command: 'media',
    positionals: ['add', './my receipt.jpg'],
    options: { platform: 'ios' },
  });
});

test.each([[[]], [['add']], [['add', '']], [['remove', 'a.jpg']], [['add', 'a.jpg', 'b.jpg']]])(
  'media refuses the CLI arguments %j',
  (positionals) => {
    expect(() => mediaCliReader(positionals, flags())).toThrow(
      expect.objectContaining({
        code: 'INVALID_ARGS',
        message: 'media requires: media add <path>',
      }),
    );
  },
);
