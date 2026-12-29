import { installedReplayCliTestEnv } from '../../../__tests__/cli-test-env.ts';
import fs from 'node:fs';
import path from 'node:path';
import { parseAllDocuments } from 'yaml';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import type { ReplayBackend } from '@agent-device/contracts/replay-backend';
import { runCliCapture } from '../../../__tests__/cli-capture.ts';
import { mkdtempForTestSync } from '@agent-device/test-kit';

const stubbedBackend = vi.hoisted(() => ({ current: undefined as ReplayBackend | undefined }));

vi.mock('@agent-device/replay-port/replay-backend-registry', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@agent-device/replay-port/replay-backend-registry')>();
  const withReplayBackend: typeof actual.withReplayBackend = (id, host, run, resolve) =>
    stubbedBackend.current
      ? Promise.resolve(run(stubbedBackend.current))
      : actual.withReplayBackend(id, host, run, resolve);
  return { ...actual, withReplayBackend };
});

describe('exportReplayScriptToMaestro', () => {
  test.each([
    ['tel:+15551234567', false],
    ['tel:+15551234567', true],
    ['mailto:agent@example.test', false],
    ['mailto:agent@example.test', true],
  ] as const)('CLI exports %s with explicit app=%s locally', async (link, withApp) => {
    const dir = mkdtempForTestSync('agent-device-export-links-');
    const sourcePath = path.join(dir, 'flow.ad');
    const outPath = path.join(dir, 'flow.yaml');
    const open = withApp ? `com.example.app ${link} --relaunch` : link;
    fs.writeFileSync(sourcePath, `open ${open}\n`);

    const env = installedReplayCliTestEnv();
    const result = await runCliCapture(['replay', 'export', sourcePath, '--json'], { env });

    expect(result.code).toBeNull();
    expect(result.calls).toEqual([]);
    expect(result.stderr).toBe('');
    const output = JSON.parse(result.stdout);
    expect(output).toEqual({
      success: true,
      data: { format: 'maestro', sourcePath, yaml: expect.any(String), warnings: [] },
    });
    expect(parseYamlDocs(output.data.yaml)).toEqual(
      withApp
        ? [
            { appId: 'com.example.app' },
            [{ launchApp: { appId: 'com.example.app', stopApp: true } }, { openLink: link }],
          ]
        : [[{ openLink: link }]],
    );

    const written = await runCliCapture(['replay', 'export', sourcePath, '--out', outPath], {
      env,
    });

    expect(written).toMatchObject({ code: null, calls: [], stderr: '', stdout: `${outPath}\n` });
    expect(fs.readFileSync(outPath, 'utf8')).toBe(output.data.yaml);
  });
});

function parseYamlDocs(script: string): unknown[] {
  return parseAllDocuments(script).map((doc) => doc.toJSON());
}

test('replay export prints each warning as one folded Warning line', async () => {
  const dir = mkdtempForTestSync('agent-device-export-warning-');
  const sourcePath = path.join(dir, 'flow.ad');
  fs.writeFileSync(sourcePath, 'open com.example.app\n');
  // The CLI opens the managed Maestro backend per export, so the stub replaces that scope; an export warning can carry a newline.
  stubbedBackend.current = {
    exportReplayScript: () => ({
      yaml: '- launchApp\n',
      warnings: [{ line: 1, action: 'open', message: 'first part\nsecond part' }],
    }),
  } as unknown as ReplayBackend;
  onTestFinished(() => {
    stubbedBackend.current = undefined;
  });

  const result = await runCliCapture([
    'replay',
    'export',
    sourcePath,
    '--out',
    path.join(dir, 'flow.yaml'),
  ]);

  expect(result.stderr).toBe('Warning: line 1: first part second part\n');
});

test.each(['same path', 'symbolic link', 'hard link'])(
  'replay export preserves the source when --out refers to it by %s',
  async (alias) => {
    const dir = mkdtempForTestSync('agent-device-export-source-');
    const source = path.join(dir, 'flow.ad');
    const script = 'open com.example.app\n';
    fs.writeFileSync(source, script);
    const output = alias === 'same path' ? source : path.join(dir, 'flow.yaml');
    if (alias === 'symbolic link') fs.symlinkSync(source, output);
    if (alias === 'hard link') fs.linkSync(source, output);

    const result = await runCliCapture(['replay', 'export', source, '--out', output, '--json'], {
      env: installedReplayCliTestEnv(),
    });

    expect(fs.readFileSync(source, 'utf8')).toBe(script);
    expect(fs.readFileSync(output, 'utf8')).toBe(script);
    expect(result).toMatchObject({ code: 1, calls: [] });
    expect(JSON.parse(result.stdout)).toMatchObject({
      success: false,
      error: { code: 'INVALID_ARGS', hint: expect.stringContaining('--out') },
    });
  },
);

test('replay export can replace an existing output separate from its source', async () => {
  const dir = mkdtempForTestSync('agent-device-export-existing-');
  const source = path.join(dir, 'flow.ad');
  const output = path.join(dir, 'flow.yaml');
  const script = 'open com.example.app\n';
  fs.writeFileSync(source, script);
  fs.writeFileSync(output, script);

  const result = await runCliCapture(['replay', 'export', source, '--out', output], {
    env: installedReplayCliTestEnv(),
  });

  expect(result).toMatchObject({ code: null, calls: [], stdout: `${output}\n` });
  expect(fs.readFileSync(source, 'utf8')).toBe(script);
  expect(fs.readFileSync(output, 'utf8')).toContain('appId: com.example.app');
});
