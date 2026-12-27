import { test } from 'vitest';
import assert from 'node:assert/strict';
import { parseArgs, usageForCommand } from '../args.ts';

test('parseArgs accepts perf area subcommands', () => {
  const frames = parseArgs(['perf', 'frames'], { strictFlags: true });
  assert.equal(frames.command, 'perf');
  assert.deepEqual(frames.positionals, ['frames']);

  const memory = parseArgs(['perf', 'memory', 'snapshot', '--kind', 'memgraph'], {
    strictFlags: true,
  });
  assert.equal(memory.command, 'perf');
  assert.deepEqual(memory.positionals, ['memory', 'snapshot']);
  assert.equal(memory.flags.kind, 'memgraph');

  const profile = parseArgs(
    ['perf', 'cpu', 'profile', 'start', '--kind', 'xctrace', '--out', 'app.trace'],
    { strictFlags: true },
  );
  assert.equal(profile.command, 'perf');
  assert.deepEqual(profile.positionals, ['cpu', 'profile', 'start']);
  assert.equal(profile.flags.kind, 'xctrace');
  assert.equal(profile.flags.out, 'app.trace');
});

test('usageForCommand advertises focused perf area subcommands', async () => {
  const help = await usageForCommand('perf');
  assert.equal(help === null, false);
  assert.match(help ?? '', /agent-device perf frames --json/);
  assert.match(help ?? '', /perf memory snapshot/);
  assert.ok(help?.includes('perf cpu profile stop [--kind xctrace|simpleperf]'));
  assert.ok(
    help?.includes('perf cpu profile report [--kind xctrace|simpleperf] [--template <name>]'),
  );
  assert.ok(help?.includes('perf trace stop [--kind xctrace|perfetto]'));
  assert.ok(help?.includes('Stop the active capture before reporting.'));
});
