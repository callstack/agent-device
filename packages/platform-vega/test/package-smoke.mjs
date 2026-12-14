import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { preparePlatformPackage } from '../../../scripts/lib/platform-package-smoke.mjs';

/**
 * A stand-in for the Vega SDK CLI, written into a directory that is on the host `PATH` the CLI and
 * the daemon are launched with and nowhere else. It answers the calls this family asks a Vega
 * Virtual Device, and appends every invocation to `logFile` so the test can prove which argv and
 * which environment reached the tool. The log path is baked into the stub rather than passed by
 * environment: the plugin spawns with the host environment it was set up with, so nothing this
 * fixture needs travels through it.
 */
function vegaStubSource(logFile, vdaPath) {
  return [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    'const args = process.argv.slice(2);',
    'const joined = args.join(" ");',
    'fs.appendFileSync(' +
      JSON.stringify(logFile) +
      String.raw`, "ARGS: " + joined + "\nPATH: " + process.env.PATH + "\nHOME: " + process.env.HOME + "\n");`,
    String.raw`const answer = (text) => process.stdout.write(text + "\n");`,
    'if (joined === "--version") answer("0.2.0");',
    'else if (joined === "which vda") answer(' + JSON.stringify(vdaPath) + ');',
    'else if (joined.includes("device list")) answer("VirtualDevice : running");',
    'else if (joined.includes("is-connected")) answer("VirtualDevice is connected");',
    'else answer("ok");',
  ].join('\n');
}

/**
 * A stand-in for the SDK's `vda`, which the Vega CLI stub names for `vega which vda`. It lists the Virtual Device
 * under its own name and answers each device command it reads from stdin between the device shell's markers,
 * appending what it ran to `logFile`.
 */
function vdaStubSource(logFile, toolkitPort) {
  return [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    'const args = process.argv.slice(2);',
    'const log = (line) => fs.appendFileSync(' +
      JSON.stringify(logFile) +
      String.raw`, line + "\n");`,
    'log("ARGS: " + args.join(" ") + " HOME: " + process.env.HOME);',
    String.raw`if (args[0] === "devices") { process.stdout.write("List of devices attached\nVirtualDevice\tdevice\n"); process.exit(0); }`,
    'if (args.includes("forward")) { process.stdout.write("' +
      toolkitPort +
      String.raw`\n"); process.exit(0); }`,
    // An open shell: each command line is answered as it arrives, followed by the end marker it names.
    'let input = "";',
    'process.stdin.on("data", (chunk) => {',
    '  input += chunk;',
    String.raw`  for (let newline = input.indexOf("\n"); newline >= 0; newline = input.indexOf("\n")) {`,
    '    const line = input.slice(0, newline);',
    '    input = input.slice(newline + 1);',
    String.raw`    const match = /^(.*) 2>\/dev\/null; status=\$\?; echo; echo (__AGENT_DEVICE_VEGA_END_\d+__) \$status$/.exec(line);`,
    '    if (!match) continue;',
    '    log("SHELL: " + match[1]);',
    String.raw`    process.stdout.write("ok\n\n" + match[2] + " 0\n");`,
    '  }',
    '});',
  ].join('\n');
}

/** A toolkit stand-in that answers every JSON-RPC request with an empty tree and logs each request body. */
function toolkitServerSource(logFile) {
  return [
    "const http = require('node:http');",
    "const fs = require('node:fs');",
    'const server = http.createServer((request, response) => {',
    '  let body = "";',
    '  request.on("data", (chunk) => (body += chunk));',
    '  request.on("end", () => {',
    '    fs.appendFileSync(' + JSON.stringify(logFile) + String.raw`, body + "\n");`,
    String.raw`    response.end('{"jsonrpc":"2.0","id":1,"result":"<root/>"}');`,
    '  });',
    '});',
    String.raw`server.listen(0, "127.0.0.1", () => process.stdout.write(server.address().port + "\n"));`,
  ].join('\n');
}

/**
 * Read the open record by its CLI-reported path. Use its directory to find follow-up records,
 * which the daemon names independently and the CLI does not report on success.
 */
function execRecordsOf(openLogPath, command) {
  const recordDir = path.dirname(openLogPath);
  const requestFiles =
    command === 'open'
      ? [openLogPath]
      : fs
          .readdirSync(recordDir)
          .filter((file) => file.endsWith('.ndjson'))
          .map((file) => path.join(recordDir, file));
  return requestFiles
    .flatMap((file) => fs.readFileSync(file, 'utf8').split('\n'))
    .filter((line) => line.includes('"phase":"exec_command"'))
    .map((line) => JSON.parse(line))
    .filter((record) => record.command === command);
}

test('packed core discovers vega only after the managed platform is installed', async () => {
  let toolkit;
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-device-vega-pack-'));
  // The Vega CLI is a host tool the plugin reads through PATH and through the home's default
  // install. A machine that has it installed would answer its own device list, so every CLI run
  // names a host that carries neither: the installed plugin then always answers its toolchain
  // report, on any machine.
  const stubBin = path.join(scratch, 'stub-bin');
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith('AGENT_DEVICE_')),
    ),
    AGENT_DEVICE_HOME: path.join(scratch, 'home'),
    AGENT_DEVICE_STATE_DIR: path.join(scratch, 'state'),
    AGENT_DEVICE_CLAIMS_DIR: path.join(scratch, 'claims'),
    AGENT_DEVICE_NO_UPDATE_NOTIFIER: '1',
  };
  const cliEnv = {
    ...env,
    PATH: [path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
    HOME: scratch,
  };
  const exec = (command, args, cwd = scratch, environment = env) =>
    execFileSync(command, args, { cwd, env: environment, encoding: 'utf8', timeout: 120_000 });
  const cli = (...args) =>
    exec(process.execPath, ['node_modules/agent-device/bin/agent-device.mjs', ...args]);
  const runCliWith = (environment, expectedExit, ...args) => {
    const invoke = () =>
      execFileSync(
        process.execPath,
        ['node_modules/agent-device/bin/agent-device.mjs', ...args, '--json'],
        { cwd: scratch, env: environment, encoding: 'utf8', timeout: 120_000 },
      );
    try {
      const reply = JSON.parse(invoke());
      assert.equal(expectedExit, 0);
      return reply;
    } catch (error) {
      if (expectedExit !== 0 && error.status === expectedExit) return JSON.parse(error.stdout);
      throw error;
    }
  };
  const runCli = (expectedExit, ...args) => runCliWith(cliEnv, expectedExit, ...args);
  // The daemon environment is captured when the CLI starts it, so the stub directory has to be on
  // the PATH of the process that launches it.
  const stubEnv = () => ({ ...cliEnv, PATH: [stubBin, cliEnv.PATH].join(path.delimiter) });
  // A `--debug` request writes its own exec records to its diagnostics record: the route proof reads
  // them back, which is what a spawn through the bundle's own host-kit copy cannot produce.
  const debugCli = (...args) =>
    execFileSync(
      process.execPath,
      ['node_modules/agent-device/bin/agent-device.mjs', ...args, '--json', '--debug'],
      { cwd: scratch, env: stubEnv(), encoding: 'utf8', timeout: 120_000 },
    );
  try {
    const coreFiles = preparePlatformPackage('vega', scratch, env);
    assert.ok(!coreFiles.some(({ path }) => path.includes('/platform-vega/')));
    assert.match(cli('help', 'tv'), /agent-device plugins add @agent-device\/vega/);

    const { error } = runCli(1, 'devices', '--platform', 'vega');
    assert.equal(error.details.reason, 'plugin-not-installed');
    assert.match(error.hint, /agent-device plugins add @agent-device\/vega/);
    // An unfiltered discovery request never names a family the core lacks: it skips Vega silently.
    runCli(0, 'devices');
    runCli(0, 'daemon', 'stop');
    runCli(0, 'plugins', 'add', './vega.tgz');
    // The Vega CLI is not installed on this host, so the plugin is active and reports its
    // toolchain instead of an absent plugin.
    const installed = runCli(1, 'devices', '--platform', 'vega');
    assert.equal(installed.error.code, 'TOOL_MISSING');
    const plugins = runCli(0, 'daemon', 'status').data.plugins;
    assert.ok(plugins.some((plugin) => plugin.platform === 'vega' && plugin.state === 'active'));

    // Now the same store with the Vega CLI present on the host `PATH`: the packed plugin must run a
    // whole interaction on calls it resolved and spawned through the host it was set up with. A
    // bundle that spawned through its own copy of the host kit would answer these replies too — and
    // leave the request's log without one exec record, which is what the trace check below refuses.
    fs.mkdirSync(stubBin, { recursive: true });
    const vegaCalls = path.join(scratch, 'vega-calls.log');
    // The device's Automation Toolkit as the forwarded port reaches it. It runs in its own process, because
    // this test drives the CLI synchronously and its own event loop cannot answer the daemon meanwhile.
    const toolkitLog = path.join(scratch, 'toolkit-requests.log');
    toolkit = spawn(process.execPath, ['-e', toolkitServerSource(toolkitLog)], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const toolkitPort = await new Promise((listening) =>
      toolkit.stdout.once('data', (chunk) => listening(Number(String(chunk).trim()))),
    );
    const vdaCalls = path.join(scratch, 'vda-calls.log');
    const vdaStub = path.join(stubBin, 'vda');
    fs.writeFileSync(vdaStub, vdaStubSource(vdaCalls, toolkitPort), 'utf8');
    fs.chmodSync(vdaStub, 0o755);
    const stub = path.join(stubBin, process.platform === 'win32' ? 'vega.cmd' : 'vega');
    fs.writeFileSync(stub, vegaStubSource(vegaCalls, vdaStub), 'utf8');
    fs.chmodSync(stub, 0o755);
    // The running daemon was launched without the stub directory, so the CLI that starts its daemon
    // must carry it, and the stub has to be off the plain host PATH before this point.
    assert.ok(
      !(cliEnv.PATH ?? '')
        .split(path.delimiter)
        .filter(Boolean)
        .some((dir) => fs.existsSync(path.join(dir, 'vega'))),
      'the fixture Vega CLI must not be reachable before the scenario adds it',
    );
    runCli(0, 'daemon', 'stop');
    const found = runCliWith(stubEnv(), 0, 'devices', '--platform', 'vega');
    assert.deepEqual(
      found.data.devices.map(({ id, platform }) => ({ id, platform })),
      [{ id: 'VirtualDevice', platform: 'vega' }],
    );
    const opened = JSON.parse(
      debugCli('open', 'com.example.app.main', '--platform', 'vega', '--target', 'tv'),
    );
    const openLogPath = opened.data.requestLogPath;
    assert.equal(typeof openLogPath, 'string', 'open must report its diagnostics record path');
    debugCli(
      'tv-remote',
      'press',
      'down',
      '--platform',
      'vega',
      '--target',
      'tv',
      '--duration-ms',
      '120',
    );
    debugCli('close', 'com.example.app.main', '--platform', 'vega');

    const recorded = fs.readFileSync(vegaCalls, 'utf8').split('\n').filter(Boolean);
    const invoked = recorded.filter((line) => line.startsWith('ARGS: '));
    const homes = recorded.filter((line) => line.startsWith('HOME: '));
    assert.equal(homes.length, invoked.length, 'each recorded call names the home it ran with');
    assert.ok(
      invoked.some((line) => line === 'ARGS: device list'),
      `discovery never asked the CLI for devices: ${invoked.join(' | ')}`,
    );
    assert.match(
      fs.readFileSync(toolkitLog, 'utf8'),
      /"method":"getPageSource"/,
      'open never read the page source over the forwarded toolkit port',
    );
    const vdaRecorded = fs.readFileSync(vdaCalls, 'utf8').split('\n').filter(Boolean);
    for (const [shellCommand, step] of [
      ["vmsgr send 'pkg://com.example.app.main'", 'open never launched the app'],
      ['inputd-cli button_press KEY_DOWN --holdDuration 120', 'the remote press never ran'],
      ["vlcm terminate-app --pkg-id 'com.example.app' --force", 'close never stopped the app'],
    ]) {
      assert.ok(
        vdaRecorded.includes(`SHELL: ${shellCommand}`),
        `${step} in the vda shell: ${vdaRecorded.join(' | ')}`,
      );
    }
    assert.ok(
      vdaRecorded
        .filter((line) => line.startsWith('ARGS: '))
        .every((line) => line.endsWith(`HOME: ${scratch}`)),
      `vda ran with homes the plugin did not build: ${vdaRecorded.join(' | ')}`,
    );
    // Each spawn got the host home the plugin was set up with, not the daemon user's home.
    assert.ok(
      homes.every((line) => line === `HOME: ${scratch}`),
      `the CLI ran with homes the plugin did not build: ${homes.join(' | ')}`,
    );

    // The route proof: every spawn a `--debug` request makes is recorded in that request's exec trace.
    // Spawned through the bundle's own host-kit copy instead, the trace is empty. On a fresh daemon,
    // `open` looks the device up with `vda` before it opens the device shell, through the host it was
    // set up with, so its record must hold those `vda` spawns and their clean exits.
    const openRecords = execRecordsOf(openLogPath, 'open');
    const vdaSpawns = openRecords.filter(
      (record) => record.data?.event === 'spawn' && record.data.command === 'vda',
    );
    assert.ok(vdaSpawns.length > 0, `open traced no vda spawn: ${JSON.stringify(openRecords)}`);
    for (const spawn of vdaSpawns.filter((record) => record.data.timeoutMs !== undefined)) {
      const exit = openRecords.find(
        (record) => record.data?.event === 'exit' && record.data.execId === spawn.data.execId,
      );
      assert.equal(exit?.data.exitCode, 0, `open's vda lookup never exited cleanly`);
    }
  } finally {
    toolkit?.kill();
    try {
      if (fs.existsSync(path.join(scratch, 'node_modules/agent-device')))
        runCli(0, 'daemon', 'stop');
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }
});
