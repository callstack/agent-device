import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'vitest';
import { runCliCapture } from '../../../__tests__/cli-capture.ts';
import {
  mkdtempForTest,
  withCapturedStderr,
  withCapturedStderrAsync,
} from '@agent-device/test-kit';
import { createReplayTestReporterRuntime } from '../reporting.ts';

function passingSuite(flow: string) {
  return {
    total: 1,
    executed: 1,
    passed: 1,
    failed: 0,
    skipped: 0,
    notRun: 0,
    durationMs: 1,
    failures: [],
    tests: [{ file: flow, session: 'smoke', status: 'passed', durationMs: 1, attempts: 1 }],
  };
}

test('test --json keeps default and custom reporter text off stdout', async () => {
  const root = await mkdtempForTest('agent-device-json-reporter-');
  const flow = path.join(root, 'smoke.ad');
  const reporter = path.join(root, 'summary.mjs');
  await fs.writeFile(flow, 'wait 1\n');
  await fs.writeFile(
    reporter,
    `export default {
      name: 'summary',
      onSuiteEnd(suite, context) { context.stdout.write(suite.passed + ' passed via custom reporter\\n'); }
    };`,
  );
  const suite = passingSuite(flow);
  const result = await runCliCapture(
    ['test', flow, '--json', '--reporter', 'default', '--reporter', reporter],
    async () => ({ ok: true, data: suite }),
  );

  assert.equal(result.code, null);
  assert.deepEqual(JSON.parse(result.stdout), { success: true, data: suite });
  assert.match(result.stderr, /Test summary:/);
  assert.match(result.stderr, /1 passed via custom reporter/);
});

test('both JUnit options expand ~/ on the CLI host and keep relative paths in the working directory', async () => {
  const cwd = await mkdtempForTest('agent-device-junit-cwd-');
  const home = await mkdtempForTest('agent-device-junit-home-');
  const flow = path.join(cwd, 'smoke.ad');
  await fs.writeFile(flow, 'wait 1\n');
  await fs.mkdir(path.join(cwd, 'reports'));
  await fs.writeFile(path.join(cwd, 'reports/relative.xml'), 'old report');

  const result = await runCliCapture(
    [
      'test',
      flow,
      '--json',
      '--reporter',
      'junit:~/reports/first.xml',
      '--report-junit',
      '~/reports/alias.xml',
      '--reporter',
      'junit:./reports/relative.xml',
    ],
    {
      cwd,
      env: { HOME: home, USERPROFILE: home },
      defaultResponse: { ok: true, data: passingSuite(flow) },
    },
  );

  assert.equal(result.code, null);
  const xml = await fs.readFile(path.join(cwd, 'reports/relative.xml'), 'utf8');
  assert.match(xml, /<testcase /);
  for (const name of ['first.xml', 'alias.xml']) {
    assert.equal(await fs.readFile(path.join(home, 'reports', name), 'utf8'), xml);
  }
  await assert.rejects(fs.stat(path.join(cwd, '~')), { code: 'ENOENT' });
});

test.each([
  ['--report-junit', './second.ad'],
  ['--reporter', 'junit:report.xml', '--json'],
])('CLI protects globbed test inputs from %s before dispatch', async (...options) => {
  const cwd = await mkdtempForTest('agent-device-junit-input-');
  const first = path.join(cwd, 'first.ad');
  const second = path.join(cwd, 'second.ad');
  await fs.writeFile(first, 'wait 1\n');
  await fs.writeFile(second, 'wait 2\n');
  await fs.link(second, path.join(cwd, 'report.xml'));

  const result = await runCliCapture(['test', '*.ad', ...options], {
    cwd,
    defaultResponse: { ok: true, data: passingSuite(first) },
  });

  assert.equal(await fs.readFile(second, 'utf8'), 'wait 2\n');
  assert.equal(result.calls.length, 0);
  assert.equal(result.code, 1);
  if (options.includes('--json')) {
    assert.equal(JSON.parse(result.stdout).error.code, 'INVALID_ARGS');
  } else {
    assert.match(result.stderr, /INVALID_ARGS/);
  }
});

test('JUnit rechecks an existing report that becomes a link to the source during the run', async () => {
  const cwd = await mkdtempForTest('agent-device-junit-link-');
  const flow = path.join(cwd, 'smoke.ad');
  const report = path.join(cwd, 'results.xml');
  await fs.writeFile(flow, 'wait 1\n');
  await fs.writeFile(report, 'old report');

  const result = await runCliCapture(
    ['test', flow, '--report-junit', report, '--json'],
    async () => {
      await fs.unlink(report);
      await fs.link(flow, report);
      return { ok: true, data: passingSuite(flow) };
    },
  );

  assert.equal(await fs.readFile(flow, 'utf8'), 'wait 1\n');
  assert.equal(result.calls.length, 1);
  assert.equal(result.code, 1);
  assert.equal(JSON.parse(result.stdout).error.code, 'INVALID_ARGS');
});

test.each([false, true])(
  'CLI rejects an empty --report-junit path before dispatch (json=%s)',
  async (json) => {
    const root = await mkdtempForTest('agent-device-empty-junit-');
    const flow = path.join(root, 'flow.ad');
    await fs.writeFile(flow, 'open Demo\n');
    const args = json ? ['--report-junit=', '--json'] : ['--report-junit', ''];

    const result = await runCliCapture(['test', flow, ...args]);

    assert.equal(result.calls.length, 0);
    assert.equal(result.code, 1);
    if (json) {
      const output = JSON.parse(result.stdout);
      assert.equal(output.error.code, 'INVALID_ARGS');
      assert.match(output.error.message, /junit test reporter requires an output path/);
    } else {
      assert.match(result.stderr, /INVALID_ARGS/);
      assert.match(result.stderr, /junit test reporter requires an output path/);
    }
  },
);

test.each([false, true])('CLI refuses a wrapping reporter exit code (json=%s)', async (json) => {
  const root = await mkdtempForTest('agent-device-reporter-exit-');
  const flow = path.join(root, 'flow.ad');
  const reporter = path.join(root, 'reporter.mjs');
  await fs.writeFile(flow, 'open Demo\n');
  await fs.writeFile(reporter, "export default { name: 'wrapping', getExitCode: () => 256 };\n");
  const failed = {
    file: flow,
    session: 'test:reporter',
    status: 'failed',
    durationMs: 1,
    attempts: 1,
    error: { message: 'fixture assertion failed' },
  };
  const result = await runCliCapture(
    ['test', flow, '--reporter', reporter, ...(json ? ['--json'] : [])],
    async () => ({
      ok: true,
      data: {
        total: 1,
        executed: 1,
        passed: 0,
        failed: 1,
        skipped: 0,
        notRun: 0,
        durationMs: 1,
        failures: [failed],
        tests: [failed],
      },
    }),
  );

  assert.equal(result.calls.length, 1);
  assert.equal(result.calls[0]?.command, 'test');
  assert.equal(result.code, 1);
  if (json) {
    const output = JSON.parse(result.stdout);
    assert.equal(output.success, false);
    assert.equal(output.error.code, 'INVALID_ARGS');
    assert.match(output.error.message, /wrapping.*getExitCode.*0 to 255/);
  } else {
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /INVALID_ARGS/);
    assert.match(result.stderr, /wrapping.*getExitCode.*0 to 255/);
  }
});

test('a test run prints command progress, such as an upload, to stderr escaped', async () => {
  const runtime = await createReplayTestReporterRuntime({});

  const stderr = withCapturedStderr(() => {
    runtime.onProgress({
      type: 'command',
      status: 'progress',
      message: 'Uploading app\u001b[8m.apk (10 B) via direct upload',
    });
  });

  assert.equal(stderr, String.raw`Uploading app\u001b[8m.apk (10 B) via direct upload` + '\n');
});

test('in a terminal, a test run writes command progress on its own row after a drawn live row', async () => {
  const previousCi = process.env.CI;
  delete process.env.CI;
  try {
    const stderr = await withCapturedStderrAsync(
      async () => {
        const runtime = await createReplayTestReporterRuntime({});
        runtime.onProgress({
          type: 'replay-test',
          file: '/tmp/checkout.yaml',
          title: 'Checkout',
          status: 'progress',
          index: 1,
          total: 1,
          stepIndex: 1,
          stepTotal: 2,
          stepCommand: 'tapOn',
        });
        runtime.onProgress({ type: 'command', status: 'progress', message: 'Uploading app.apk' });
        await runtime.reporters[0]?.onSuiteEnd?.(
          {
            total: 0,
            executed: 0,
            passed: 0,
            failed: 0,
            skipped: 0,
            notRun: 0,
            durationMs: 0,
            failures: [],
            tests: [],
          },
          runtime.context,
        );
      },
      { interactive: true },
    );

    assert.ok(stderr.includes('\r\u001B[2KUploading app.apk\n'), JSON.stringify(stderr));
  } finally {
    if (previousCi !== undefined) process.env.CI = previousCi;
  }
});

test('a custom reporter never receives command progress, so its hook cannot fail the run', async () => {
  const root = await mkdtempForTest('agent-device-reporter-progress-');
  const reporter = path.join(root, 'reporter.mjs');
  await fs.writeFile(
    reporter,
    "export default { name: 'thrower', onCommandProgress() { throw new Error('hook failed'); } };\n",
  );
  const runtime = await createReplayTestReporterRuntime({ reporter: [reporter] });

  const stderr = withCapturedStderr(() => {
    runtime.onProgress({ type: 'command', status: 'progress', message: 'Uploading app.apk' });
  });

  assert.equal(stderr, 'Uploading app.apk\n');
});

test('a command progress line that cannot be written is reported and does not fail the run', async () => {
  const runtime = await createReplayTestReporterRuntime({});
  const written: string[] = [];
  runtime.context.stderr.write = (text) => {
    if (text.includes('Uploading')) throw new Error('write\u001b[8m failed');
    written.push(text);
    return true;
  };

  runtime.onProgress({ type: 'command', status: 'progress', message: 'Uploading app.apk' });

  assert.deepEqual(written, [String.raw`Command progress failed: write\u001b[8m failed` + '\n']);
});
