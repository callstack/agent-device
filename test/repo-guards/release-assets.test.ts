import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { test as vitestTest } from 'vitest';
import { parse } from 'yaml';
import { writeZipFixture } from '@agent-device/host-kit/archive-fixtures';
import { mkdtempForTestSync } from '@agent-device/test-kit';

const repo = path.resolve(import.meta.dirname, '../..');
const HELPER_PROTOCOL_SOURCE = path.join(
  repo,
  'android/snapshot-helper/src/main/java/com/callstack/agentdevice/snapshothelper/HelperProtocol.java',
);
const workflows = ['release-ios-runner.yml', 'release-android-snapshot-helper.yml'];
const test = vitestTest.skipIf(process.platform === 'win32');

vitestTest(
  'the unsigned Android helper checker rejects corrupted payloads and trailing bytes',
  async () => {
    const apk = path.join(mkdtempForTestSync('unsigned-android-helper-'), 'helper.apk');
    await writeZipFixture(
      apk,
      ['AndroidManifest.xml', 'classes.dex', 'resources.arsc'].map((name) => ({
        name,
        mode: 0o100644,
        data: 'fixture',
      })),
    );
    const check = () =>
      spawnSync(
        process.execPath,
        [path.join(repo, 'scripts/check-unsigned-android-helper.mjs'), apk],
        {
          encoding: 'utf8',
        },
      );
    const valid = check();
    assert.equal(valid.status, 0, valid.stderr);
    assert.match(valid.stdout, /^[a-f0-9]{64}\n$/);

    const archive = fs.readFileSync(apk);
    fs.appendFileSync(apk, 'trailing bytes');
    const trailing = check();
    assert.equal(trailing.status, 1, trailing.stderr);
    assert.match(trailing.stderr, /ZIP directory ending at EOF/);

    const firstPayload = 30 + Buffer.byteLength('AndroidManifest.xml');
    archive.writeUInt8(archive.readUInt8(firstPayload) ^ 1, firstPayload);
    fs.writeFileSync(apk, archive);
    const corrupted = check();
    assert.equal(corrupted.status, 1, corrupted.stderr);
    assert.match(corrupted.stderr, /APK entry checksum or length mismatch/);
  },
);

vitestTest(
  'the unsigned Android helper checker rejects bytes after the deflate stream',
  async () => {
    const apk = path.join(mkdtempForTestSync('unsigned-android-helper-'), 'helper.apk');
    const names = ['AndroidManifest.xml', 'classes.dex', 'resources.arsc'];
    await writeZipFixture(
      apk,
      names.map((name) => ({ name, mode: 0o100644, data: 'fixture' })),
    );
    const archive = fs.readFileSync(apk);
    const directoryStart = archive.readUInt32LE(archive.length - 6);
    const directory = archive.subarray(directoryStart);
    const lastEntry = 2 * 46 + Buffer.byteLength('AndroidManifest.xmlclasses.dex');
    const lastLocal = directory.readUInt32LE(lastEntry + 42);
    const payload = directoryStart - Buffer.byteLength('fixture');
    const deflated = deflateRawSync(archive.subarray(payload, directoryStart));
    const check = (packed: Buffer) => {
      archive.writeUInt16LE(8, lastLocal + 8);
      archive.writeUInt32LE(packed.length, lastLocal + 18);
      directory.writeUInt16LE(8, lastEntry + 10);
      directory.writeUInt32LE(packed.length, lastEntry + 20);
      directory.writeUInt32LE(payload + packed.length, directory.length - 6);
      fs.writeFileSync(apk, Buffer.concat([archive.subarray(0, payload), packed, directory]));
      return spawnSync(
        process.execPath,
        [path.join(repo, 'scripts/check-unsigned-android-helper.mjs'), apk],
        {
          encoding: 'utf8',
        },
      );
    };
    const valid = check(deflated);
    assert.equal(valid.status, 0, valid.stderr);
    const trailing = check(Buffer.concat([deflated, Buffer.from('trailing')]));
    assert.equal(trailing.status, 1, trailing.stderr);
    assert.match(trailing.stderr, /unexpected bytes after APK deflate stream/);
  },
);

type Step = {
  name: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, string>;
};

function fixture(sdk: 'iphonesimulator' | 'watchsimulator' = 'iphonesimulator') {
  const root = fs.realpathSync(mkdtempForTestSync('release-assets-'));
  const scripts = path.join(root, 'scripts');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(scripts);
  fs.mkdirSync(bin);
  for (const name of [
    'release-version.mjs',
    'package-ios-simulator-runner.sh',
    'package-android-helper.sh',
  ]) {
    fs.copyFileSync(path.join(repo, 'scripts', name), path.join(scripts, name));
  }
  // The packaging script reads the helper's wire version from its source, so the staged project
  // carries that one source file at the path a real checkout has.
  const stagedHelperProtocol = path.join(
    root,
    'android/snapshot-helper/src/main/java/com/callstack/agentdevice/snapshothelper/HelperProtocol.java',
  );
  fs.mkdirSync(path.dirname(stagedHelperProtocol), { recursive: true });
  fs.copyFileSync(HELPER_PROTOCOL_SOURCE, stagedHelperProtocol);
  for (const name of [
    'mkdir',
    'dirname',
    'basename',
    'find',
    'sort',
    'head',
    'awk',
    'rm',
    'mktemp',
    'sh',
    'touch',
    'cp',
    'sed',
  ]) {
    const executable = (process.env.PATH ?? '')
      .split(path.delimiter)
      .map((dir) => path.join(dir, name))
      .find((candidate) => fs.existsSync(candidate));
    assert.ok(executable, `missing ${name}`);
    fs.symlinkSync(executable, path.join(bin, name));
  }
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  const tool = (name: string, body: string) => {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nset -eu\n${body}\n`, { mode: 0o755 });
  };
  tool('shasum', String.raw`printf 'abc123  file\n'`);
  tool('ditto', 'mkdir -p "$2"');
  tool('tar', 'printf archive > "$2"');
  tool(
    'plistbuddy',
    `case "$3" in
  *xctestrun) printf '%s\\n' '__TESTROOT__/Runner.app' ;;
  *) case "$2" in *DTPlatformName*) echo "${sdk}" ;; *CFBundleIdentifier*) printf '%s\\n' 'com.example.runner' ;; *) printf '%s\\n' 'Runner "quoted" \\ path' ;; esac ;;
esac`,
  );
  const ios = path.join(scripts, 'package-ios-simulator-runner.sh');
  fs.writeFileSync(
    ios,
    fs.readFileSync(ios, 'utf8').replace('/usr/libexec/PlistBuddy', path.join(bin, 'plistbuddy')),
  );
  fs.writeFileSync(
    path.join(scripts, 'build-android-helper.sh'),
    `#!/bin/sh
set -eu
printf built > "$FIXTURE_BUILD_MARKER"
mkdir -p "$2"
apk="$2/agent-device-android-$AGENT_DEVICE_ANDROID_HELPER-helper-$1.apk"
printf apk > "$apk"
printf 'apk=%s\\nversion_code=123\\n' "$apk"
`,
  );
  const products = path.join(root, 'derived/Build/Products');
  fs.mkdirSync(path.join(products, 'Runner.app'), { recursive: true });
  fs.writeFileSync(path.join(products, `fixture-${sdk}.xctestrun`), '');
  const env = {
    PATH: bin,
    HOME: root,
    TMPDIR: root,
    AGENT_DEVICE_IOS_RUNNER_DERIVED_PATH: path.join(root, 'derived'),
    FIXTURE_BUILD_MARKER: path.join(root, 'built'),
    GITHUB_SERVER_URL: 'https://example.invalid/"quoted"\\path',
    GITHUB_REPOSITORY: 'owner/repo',
  };
  return { root, scripts, env, marker: path.join(root, 'marker'), tool };
}

function androidBuildFixture(helper: 'snapshot' | 'ime') {
  const f = fixture();
  fs.copyFileSync(
    path.join(repo, 'scripts/build-android-helper.sh'),
    path.join(f.scripts, 'build-android-helper.sh'),
  );
  f.tool('javac', ':');
  f.tool('java', ':');
  f.tool('zip', ':');
  f.tool('keytool', 'printf invoked > "$FIXTURE_KEYTOOL_MARKER"');
  f.tool(
    'd8',
    `while [ "$#" -gt 0 ]; do
  case "$1" in --output) shift; printf dex > "$1/classes.dex" ;; esac
  shift
done`,
  );
  f.tool(
    'aapt2',
    String.raw`if [ "$1" = compile ]; then exit 0; fi
printf '%s\n' "$@" > "$FIXTURE_AAPT_ARGS"
while [ "$#" -gt 0 ]; do
  case "$1" in -o) shift; printf apk > "$1" ;; esac
  shift
done`,
  );
  f.tool('zipalign', 'cp "$3" "$4"');
  f.tool(
    'apksigner',
    `if [ "$1" = verify ]; then exit 0; fi
while [ "$#" -gt 0 ]; do
  case "$1" in
    --ks) shift; printf '%s' "$1" > "$FIXTURE_SIGNING_STORE" ;;
    --out) shift; output="$1" ;;
  esac
  shift
done
printf signed > "$output"`,
  );
  const sdk = path.join(f.root, 'sdk');
  const buildTools = path.join(sdk, 'build-tools', '36.0.0');
  const platform = path.join(sdk, 'platforms', 'android-36');
  fs.mkdirSync(buildTools, { recursive: true });
  fs.mkdirSync(platform, { recursive: true });
  fs.writeFileSync(path.join(platform, 'android.jar'), '');
  for (const name of ['aapt2', 'd8', 'zipalign', 'apksigner']) {
    fs.symlinkSync(path.join(f.env.PATH, name), path.join(buildTools, name));
  }
  for (const sourceSet of ['main', 'test']) {
    fs.mkdirSync(path.join(f.root, 'android', `${helper}-helper`, 'src', sourceSet, 'java'), {
      recursive: true,
    });
  }
  return {
    ...f,
    env: {
      ...f.env,
      ANDROID_HOME: sdk,
      AGENT_DEVICE_ANDROID_BUILD_TOOLS: '36.0.0',
      AGENT_DEVICE_ANDROID_HELPER: helper,
      FIXTURE_AAPT_ARGS: path.join(f.root, 'aapt-args'),
      FIXTURE_KEYTOOL_MARKER: path.join(f.root, 'keytool-called'),
      FIXTURE_SIGNING_STORE: path.join(f.root, 'signing-store'),
    },
  };
}

function run(root: string, env: Record<string, string>, script: string, args: string[] = []) {
  return spawnSync('/bin/sh', [script, ...args], { cwd: root, env, encoding: 'utf8' });
}

function workflowSteps(workflow: string): Step[] {
  const doc = parse(fs.readFileSync(path.join(repo, '.github/workflows', workflow), 'utf8')) as {
    jobs: Record<string, { steps: Step[] }>;
  };
  return Object.values(doc.jobs).flatMap((job) => job.steps);
}

function metadataStep(workflow: string): Step {
  const step = workflowSteps(workflow).find(
    (candidate) => candidate.name === 'Resolve release metadata',
  );
  assert.ok(step?.run);
  return step;
}

for (const workflow of workflows) {
  for (const [label, makeTag, valid] of [
    ['stable', () => 'v1.2.3', true],
    ['development', () => 'v1.2.3-dev', true],
    ['prerelease and build', () => 'v1.2.3-rc.1+build.42', true],
    ['leading zero', () => 'v01.2.3', false],
    ['leading zero prerelease', () => 'v1.2.3-01', false],
    ['newline', () => 'v1.2.3\n', false],
    ['quote', () => 'v1.2.3"bad', false],
    ['command substitution', (marker: string) => `v1.2.3$(touch ${marker})`, false],
  ] as const) {
    test(`${workflow} handles ${label} as data`, () => {
      const f = fixture();
      const historical = path.join(f.root, 'historical.mjs');
      fs.writeFileSync(historical, "console.error('unknown command'); process.exit(1);\n");
      const repositories: Record<string, Record<string, string>> = {
        caller: {
          '${{ inputs.checkout_ref || github.ref }}': historical,
          '${{ github.ref }}': historical,
          'refs/tags/${{ inputs.release_tag }}': historical,
          '${{ needs.compile-helper.outputs.commit }}': historical,
          '${{ github.workflow_sha }}': historical,
          '${{ job.workflow_sha }}': historical,
        },
        '${{ job.workflow_repository }}': {
          '${{ github.workflow_sha }}': historical,
          '${{ job.workflow_sha }}': path.join(repo, 'scripts/release-version.mjs'),
        },
      };
      for (const checkout of workflowSteps(workflow).filter((step) =>
        step.name.startsWith('Checkout'),
      )) {
        const revisions = repositories[checkout.with?.repository ?? 'caller'];
        const source = revisions?.[checkout.with?.ref ?? ''];
        assert.ok(source, `unexpected checkout ref: ${checkout.with?.ref}`);
        const destination = path.join(
          f.root,
          checkout.with?.path ?? '',
          'scripts/release-version.mjs',
        );
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.copyFileSync(source, destination);
      }
      const tag = makeTag(f.marker);
      const step = metadataStep(workflow);
      const inputExpression = '${{ inputs.release_tag }}';
      const output = path.join(f.root, 'output');
      const script = path.join(f.root, 'step.sh');
      fs.writeFileSync(script, step.run!.replaceAll(inputExpression, tag));
      const stepEnv = Object.fromEntries(
        Object.entries(step.env ?? {}).map(([key, value]) => [
          key,
          value.replaceAll(inputExpression, tag),
        ]),
      );
      const result = spawnSync('/bin/bash', [script], {
        cwd: f.root,
        env: { ...f.env, ...stepEnv, GITHUB_OUTPUT: output },
        encoding: 'utf8',
      });
      assert.equal(fs.existsSync(f.marker), false);
      if (valid) {
        assert.equal(result.status, 0, result.stderr);
        assert.equal(fs.readFileSync(output, 'utf8'), `tag=${tag}\nversion=${tag.slice(1)}\n`);
      } else {
        assert.notEqual(result.status, 0, tag);
        assert.equal(fs.existsSync(output), false);
      }
    });
  }
}

test('package scripts reject invalid input before build or output', () => {
  const f = fixture();
  for (const tag of ['v1.2.3-01', 'v1.2.3\n', 'v1.2.3"bad', `v1.2.3$(touch ${f.marker})`]) {
    for (const script of ['package-ios-simulator-runner.sh', 'package-android-helper.sh']) {
      const output = path.join(f.root, 'invalid-output');
      const result = run(
        f.root,
        { ...f.env, AGENT_DEVICE_ANDROID_HELPER: 'snapshot' },
        path.join(f.scripts, script),
        ['1.2.3', tag, output],
      );
      assert.notEqual(result.status, 0);
      assert.equal(fs.existsSync(output), false);
      assert.equal(fs.existsSync(f.env.FIXTURE_BUILD_MARKER), false);
      assert.equal(fs.existsSync(f.marker), false);
    }
  }
});

for (const [version, tag] of [
  ['1.2.3', 'v1.2.3'],
  ['1.2.3-dev', 'v1.2.3-dev'],
  ['1.2.3-rc.1+build.42', 'v1.2.3-rc.1+build.42'],
] as const) {
  for (const helper of ['ios', 'watchos', 'snapshot', 'ime']) {
    for (const repository of ['', 'owner/repo']) {
      test(`${helper} ${version} manifest encodes ${repository ? 'URL' : 'null URL'} metadata`, () => {
        const apple = helper === 'ios' || helper === 'watchos';
        const sdk = helper === 'watchos' ? 'watchsimulator' : 'iphonesimulator';
        const f = fixture(sdk);
        const output = path.join(f.root, 'output');
        const script = apple ? 'package-ios-simulator-runner.sh' : 'package-android-helper.sh';
        const args = helper === 'ime' ? [version, output] : [version, tag, output];
        const result = run(
          f.root,
          {
            ...f.env,
            GITHUB_REPOSITORY: repository,
            ...(apple
              ? { AGENT_DEVICE_XCUITEST_PLATFORM: helper }
              : { AGENT_DEVICE_ANDROID_HELPER: helper }),
          },
          path.join(f.scripts, script),
          args,
        );
        assert.equal(result.status, 0, result.stderr);
        const manifestName = fs.readdirSync(output).find((name) => name.endsWith('.manifest.json'));
        assert.ok(manifestName);
        const manifest = JSON.parse(fs.readFileSync(path.join(output, manifestName), 'utf8'));
        assert.equal(manifest.version, version);
        const assetUrl = (asset: string) =>
          repository
            ? `${f.env.GITHUB_SERVER_URL}/${repository}/releases/download/${tag}/${asset}`
            : null;
        if (apple) {
          assert.equal(manifest.platform_target, sdk);
          assert.equal(manifest.release_tag, tag);
          assert.equal(manifest.bundle_name, String.raw`Runner "quoted" \ path`);
          assert.equal(manifest.bundle_id, 'com.example.runner');
          assert.equal(manifest.asset_name, `agent-device-${helper}-runner-${version}.app.tar.gz`);
          assert.equal(manifest.asset_url, assetUrl(manifest.asset_name));
        } else {
          assert.equal(manifest.versionCode, 123);
          assert.equal(manifest.assetName, `agent-device-android-${helper}-helper-${version}.apk`);
          if (helper === 'snapshot') {
            assert.equal(manifest.releaseTag, tag);
            assert.equal(manifest.minSdk, 23);
            assert.equal(manifest.targetSdk, 36);
            assert.equal(manifest.apkUrl, assetUrl(manifest.assetName));
            assert.equal(
              manifest.helperApiVersion,
              Number(
                /HELPER_API_VERSION = "(\d+)"/.exec(
                  fs.readFileSync(HELPER_PROTOCOL_SOURCE, 'utf8'),
                )?.[1],
              ),
            );
          } else {
            assert.equal(
              manifest.serviceComponent,
              'com.callstack.agentdevice.imehelper/.TestInputMethodService',
            );
          }
        }
      });
    }
  }
}

for (const helper of ['snapshot', 'ime'] as const) {
  for (const version of ['1.2.3', '1.2.3-dev', '1.2.3+build.42', '1.2.3-rc.1+build.42']) {
    test(`${helper} ${version} preserves the base release version code`, () => {
      const f = androidBuildFixture(helper);
      const result = run(f.root, f.env, path.join(f.scripts, 'build-android-helper.sh'), [
        version,
        path.join(f.root, 'output'),
      ]);
      assert.equal(result.status, 0, result.stderr);
      assert.ok(result.stdout.includes('version_code=1002003\n'));
      const args = fs.readFileSync(f.env.FIXTURE_AAPT_ARGS, 'utf8').trimEnd().split('\n');
      assert.equal(args[args.indexOf('--version-code') + 1], '1002003');
      assert.equal(args[args.indexOf('--version-name') + 1], version);
    });
  }
}

test('a publishing helper build without a release keystore fails instead of using a throwaway key', () => {
  const f = androidBuildFixture('snapshot');
  const result = run(
    f.root,
    { ...f.env, AGENT_DEVICE_ANDROID_HELPER_RELEASE: '1' },
    path.join(f.scripts, 'build-android-helper.sh'),
    ['1.2.3', path.join(f.root, 'output')],
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /requires AGENT_DEVICE_ANDROID_KEYSTORE/);
  assert.equal(fs.existsSync(f.env.FIXTURE_KEYTOOL_MARKER), false);
});

test('a publishing helper build signs with the supplied keystore', () => {
  const f = androidBuildFixture('snapshot');
  const keystore = path.join(f.root, 'release.keystore');
  fs.writeFileSync(keystore, 'fixture key');
  const result = run(
    f.root,
    {
      ...f.env,
      AGENT_DEVICE_ANDROID_HELPER_RELEASE: '1',
      AGENT_DEVICE_ANDROID_KEYSTORE: keystore,
      AGENT_DEVICE_ANDROID_KEYSTORE_PASSWORD: 'fixture-password',
    },
    path.join(f.scripts, 'build-android-helper.sh'),
    ['1.2.3', path.join(f.root, 'output')],
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(f.env.FIXTURE_SIGNING_STORE, 'utf8'), keystore);
  assert.equal(fs.existsSync(f.env.FIXTURE_KEYTOOL_MARKER), false);
});

test('unsigned compilation writes the aligned APK and packaging refuses it', () => {
  const f = androidBuildFixture('snapshot');
  const output = path.join(f.root, 'output');
  const env = { ...f.env, AGENT_DEVICE_ANDROID_HELPER_UNSIGNED: '1' };
  const compiled = run(f.root, env, path.join(f.scripts, 'build-android-helper.sh'), [
    '1.2.3',
    output,
  ]);
  assert.equal(compiled.status, 0, compiled.stderr);
  assert.equal(
    fs.readFileSync(path.join(output, 'agent-device-android-snapshot-helper-1.2.3.apk'), 'utf8'),
    'apk',
  );
  const attemptedPackage = run(f.root, env, path.join(f.scripts, 'package-android-helper.sh'), [
    '1.2.3',
    'v1.2.3',
    output,
  ]);
  assert.notEqual(attemptedPackage.status, 0);
  assert.match(attemptedPackage.stderr, /Cannot package an unsigned Android helper APK/);
  assert.deepEqual(fs.readdirSync(output), ['agent-device-android-snapshot-helper-1.2.3.apk']);
});

test('release packaging preserves the signed helper bytes after checking certificate and identity', () => {
  const f = androidBuildFixture('ime');
  const signed = path.join(f.root, 'signed');
  const output = path.join(f.root, 'output');
  const version = '1.2.3';
  const file = 'agent-device-android-ime-helper-1.2.3.apk';
  const fingerprint = 'a'.repeat(64);
  fs.mkdirSync(signed);
  fs.writeFileSync(path.join(signed, file), 'release-signed APK bytes');
  f.tool(
    'apksigner',
    `[ "$1" = verify ]
printf '%s\\n' 'Signer #1 certificate SHA-256 digest: ${fingerprint}'`,
  );
  f.tool(
    'aapt2',
    `[ "$1" = dump ] && [ "$2" = badging ]
printf '%s\\n' "package: name='com.callstack.agentdevice.imehelper' versionCode='1002003' versionName='1.2.3' platformBuildVersionCode='36'"`,
  );
  const env = {
    ...f.env,
    AGENT_DEVICE_ANDROID_HELPER_RELEASE: '1',
    AGENT_DEVICE_ANDROID_SIGNED_HELPERS_DIR: signed,
    AGENT_DEVICE_ANDROID_HELPER_CERTIFICATE_SHA256: fingerprint,
  };
  const script = path.join(f.scripts, 'package-android-helper.sh');
  const result = run(f.root, env, script, [version, output]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(path.join(output, file), 'utf8'), 'release-signed APK bytes');
  assert.equal(fs.existsSync(f.env.FIXTURE_AAPT_ARGS), false);

  const otherFingerprint = 'b'.repeat(64);
  const rejected = run(
    f.root,
    { ...env, AGENT_DEVICE_ANDROID_HELPER_CERTIFICATE_SHA256: otherFingerprint },
    script,
    [version, path.join(f.root, 'rejected')],
  );
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /certificate does not match/);
  assert.equal(fs.existsSync(path.join(f.root, 'rejected', file)), false);
});
