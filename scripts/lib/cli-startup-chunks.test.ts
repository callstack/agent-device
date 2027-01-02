import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createCliStartupChunkNamer } from './cli-startup-chunks.ts';

const modules: Record<string, { imports?: string[]; lazy?: string[] }> = {
  cli: { imports: ['client', 'flags'], lazy: ['report'] },
  client: { imports: ['socket', 'errors'] },
  flags: { imports: ['errors'] },
  socket: {},
  errors: {},
  report: {},
  daemon: { imports: ['errors'], lazy: ['socket'] },
  sdk: { imports: ['client'] },
};
const graph = {
  getModuleInfo: (id: string) =>
    modules[id]
      ? {
          importedIds: modules[id].imports ?? [],
          dynamicallyImportedIds: modules[id].lazy ?? [],
        }
      : null,
};

test('startup modules share a chunk only when the same consumers reach them', () => {
  const name = createCliStartupChunkNamer(['cli'], ['daemon', 'sdk'], new Map([['cli', 'cli']]));
  assert.equal(name('cli', graph), 'cli');
  assert.equal(name('flags', graph), 'cli');
  const shared = ['client', 'socket', 'errors'].map((id) => name(id, graph));
  assert.equal(new Set(shared).size, 3);
  assert.ok(shared.every((chunk) => chunk?.startsWith('cli-shared-')));
  for (const id of ['report', 'daemon', 'sdk']) assert.equal(name(id, graph), null);
});

test('a renamed startup module fails the build', () => {
  const name = createCliStartupChunkNamer(['cli', 'moved'], [], new Map());
  assert.throws(() => name('cli', graph), /missing module: moved/);
});
