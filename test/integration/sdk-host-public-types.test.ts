import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCmdSync } from '@agent-device/host-kit/command';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const TSC_BIN = path.join(repoRoot, 'node_modules/.bin/tsc');
const COMMAND_TIMEOUT_MS = 120_000;

function ensureBuiltPackage(): void {
  const declarationPath = path.join(repoRoot, 'dist', 'src', 'index.d.ts');
  if (fs.existsSync(declarationPath)) return;

  runCmdSync('pnpm', ['build'], {
    cwd: repoRoot,
    timeoutMs: COMMAND_TIMEOUT_MS,
  });
}

test('internal helper types require explicit hosts', () => {
  ensureBuiltPackage();

  // Keep the fixture under the package root so TypeScript resolves the
  // package self-reference through package.json's compiled `types` export.
  const tempRoot = fs.mkdtempSync(path.join(repoRoot, '.tmp-sdk-host-types-'));
  try {
    fs.writeFileSync(
      path.join(tempRoot, 'tsconfig.json'),
      JSON.stringify(
        {
          compilerOptions: {
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            allowImportingTsExtensions: true,
            skipLibCheck: true,
            noEmit: true,
            strict: true,
            types: ['node'],
          },
          include: ['fixture.ts'],
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(tempRoot, 'fixture.ts'),
      `import { runAndroidShell, runAndroidExecOut } from '../src/sdk/android-adb.ts';
import { resolveAndroidArchivePackageName } from '../src/sdk/artifacts.ts';
import { prepareMetroRuntime } from '../src/sdk/metro.ts';
import { resolveRemoteConfigProfile } from '../src/sdk/remote-config.ts';
import { createLocalArtifactAdapter, type LocalArtifactAdapterOptions } from '../src/sdk/io.ts';

const host = { env: {}, cwd: '/workspace' };
declare const device: Parameters<typeof runAndroidShell>[0];
runAndroidShell(device, ['id'], host);
runAndroidExecOut(device, ['id'], host);
resolveAndroidArchivePackageName('app.apk', host);
prepareMetroRuntime({}, host);
resolveRemoteConfigProfile({ configPath: 'remote.json', ...host });
createLocalArtifactAdapter({ cwd: host.cwd });
// @ts-expect-error Android shell requires a host.
runAndroidShell(device, ['id']);
// @ts-expect-error Android exec-out requires a host.
runAndroidExecOut(device, ['id']);
// @ts-expect-error Archive inspection requires a host.
resolveAndroidArchivePackageName('app.apk');
// @ts-expect-error Metro requires a host.
prepareMetroRuntime({});
// @ts-expect-error Remote config requires env, including when it is empty.
resolveRemoteConfigProfile({ configPath: 'remote.json', cwd: host.cwd });
// @ts-expect-error Local artifact I/O requires cwd.
createLocalArtifactAdapter();
// @ts-expect-error Local artifact options require cwd.
const missingCwd: LocalArtifactAdapterOptions = {};
void missingCwd;
`,
    );

    const result = runCmdSync(
      TSC_BIN,
      ['--noEmit', '-p', path.join(tempRoot, 'tsconfig.json'), '--pretty', 'false'],
      {
        cwd: tempRoot,
        timeoutMs: COMMAND_TIMEOUT_MS,
        allowFailure: true,
      },
    );

    assert.equal(
      result.exitCode,
      0,
      `The compiled agent-device SDK declarations no longer preserve the downstream contract:\n${result.stdout}${result.stderr}`,
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('public SDK and contracts entries export typed logs read contracts', () => {
  ensureBuiltPackage();

  const tempRoot = fs.mkdtempSync(path.join(repoRoot, '.tmp-sdk-logs-types-'));
  try {
    fs.writeFileSync(
      path.join(tempRoot, 'tsconfig.json'),
      JSON.stringify(
        {
          compilerOptions: {
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            skipLibCheck: true,
            noEmit: true,
            strict: true,
            types: ['node'],
          },
          include: ['fixture.ts'],
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(tempRoot, 'fixture.ts'),
      `import {
  createAgentDeviceClient,
  type AppLogEntry,
  type AppLogEntryLevel,
  type AppLogState,
  type LogsClearResult,
  type LogsMarkResult,
  type LogsOptions,
  type LogsReadResult,
  type LogsStartResult,
} from 'agent-device';
import type {
  AppLogEntry as ContractAppLogEntry,
  AppLogEntryLevel as ContractAppLogEntryLevel,
  AppLogState as ContractAppLogState,
  LogsClearResult as ContractLogsClearResult,
  LogsMarkResult as ContractLogsMarkResult,
  LogsOptions as ContractLogsOptions,
  LogsReadResult as ContractLogsReadResult,
  LogsStartResult as ContractLogsStartResult,
} from 'agent-device/contracts';

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

async function check(): Promise<void> {
  const client = createAgentDeviceClient();
  const started = await client.observability.logs({ action: 'start' });
  const cleared = await client.observability.logs({ action: 'clear', restart: true });
  const marked = await client.observability.logs({ action: 'mark', message: 'step' });
  const page = await client.observability.logs({
    action: 'read',
    limit: 50,
    cursor: started.cursor ?? cleared.cursor ?? marked.cursor,
  });

  const checks: [
    Equal<typeof started, LogsStartResult>,
    Equal<typeof cleared, LogsClearResult>,
    Equal<typeof marked, LogsMarkResult>,
    Equal<typeof page, LogsReadResult>,
    Equal<(typeof page.entries)[number], AppLogEntry>,
    Equal<NonNullable<(typeof page.entries)[number]['level']>, AppLogEntryLevel>,
    Equal<typeof page.state, AppLogState>,
    Equal<AppLogEntry, ContractAppLogEntry>,
    Equal<AppLogEntryLevel, ContractAppLogEntryLevel>,
    Equal<AppLogState, ContractAppLogState>,
    Equal<LogsReadResult, ContractLogsReadResult>,
    Equal<LogsStartResult, ContractLogsStartResult>,
    Equal<LogsClearResult, ContractLogsClearResult>,
    Equal<LogsMarkResult, ContractLogsMarkResult>,
    Equal<LogsOptions, ContractLogsOptions>,
  ] = [true, true, true, true, true, true, true, true, true, true, true, true, true, true, true];
  void checks;
}

void check;
`,
    );

    const result = runCmdSync(
      TSC_BIN,
      ['--noEmit', '-p', path.join(tempRoot, 'tsconfig.json'), '--pretty', 'false'],
      {
        cwd: tempRoot,
        timeoutMs: COMMAND_TIMEOUT_MS,
        allowFailure: true,
      },
    );

    assert.equal(
      result.exitCode,
      0,
      `The compiled agent-device and agent-device/contracts declarations failed typed logs checks:\n${result.stdout}${result.stderr}`,
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
