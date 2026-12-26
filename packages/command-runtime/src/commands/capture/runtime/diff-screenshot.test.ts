import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PNG } from '@agent-device/capture-kit/png';
import { test } from 'vitest';
import type {
  AgentDeviceBackend,
  BackendScreenshotOptions,
  BackendScreenshotResult,
} from '@agent-device/contracts/backend';
import { createLocalArtifactAdapter } from '@agent-device/host-kit/local-artifact-adapter';
import { createAgentDevice } from '../../../runtime.ts';
import { localCommandPolicy } from '@agent-device/contracts/command-policy';
import type { CommandSessionStore } from '@agent-device/contracts/runtime-contract';
import { mkdtempForTestSync } from '@agent-device/test-kit';

const sessions = {
  get: () => undefined,
  set: () => {},
} satisfies CommandSessionStore;

test('runtime diff screenshot captures live current image and cleans temporary capture', async () => {
  const dir = mkdtempForTestSync('runtime-diff-screenshot-');
  const baseline = path.join(dir, 'baseline.png');
  const diffOut = path.join(dir, 'diff.png');
  let capturedCurrentPath: string | undefined;
  let capturedOptions: BackendScreenshotOptions | undefined;

  fs.writeFileSync(baseline, solidPngBuffer(10, 10, { r: 0, g: 0, b: 0 }));

  try {
    const device = createAgentDevice({
      backend: createScreenshotBackend((outPath, options) => {
        capturedCurrentPath = outPath;
        capturedOptions = options;
        fs.writeFileSync(outPath, solidPngBuffer(10, 10, { r: 255, g: 255, b: 255 }));
        return { path: outPath };
      }),
      artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
      sessions,
      policy: localCommandPolicy(),
    });

    const result = await device.capture.diffScreenshot({
      baseline: { kind: 'path', path: baseline },
      current: { kind: 'live' },
      out: { kind: 'path', path: diffOut },
      threshold: 0,
      surface: 'menubar',
    });

    assert.equal(result.match, false);
    assert.equal(result.differentPixels, 100);
    assert.equal(result.diffPath, diffOut);
    assert.equal(fs.existsSync(diffOut), true);
    assert.equal(typeof capturedCurrentPath, 'string');
    assert.equal(fs.existsSync(capturedCurrentPath!), false);
    assert.equal(capturedOptions?.surface, 'menubar');
    assert.equal(capturedOptions?.normalizeStatusBar, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runtime diff screenshot compares supplied current image without backend capture', async () => {
  const dir = mkdtempForTestSync('runtime-diff-screenshot-');
  const baseline = path.join(dir, 'baseline.png');
  const current = path.join(dir, 'current.png');
  fs.writeFileSync(baseline, solidPngBuffer(10, 10, { r: 0, g: 0, b: 0 }));
  fs.writeFileSync(current, solidPngBuffer(10, 10, { r: 255, g: 255, b: 255 }));

  try {
    const device = createAgentDevice({
      backend: createScreenshotBackend(() => {
        throw new Error('capture should not be called');
      }),
      artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
      sessions,
      policy: localCommandPolicy(),
    });

    const result = await device.capture.diffScreenshot({
      baseline: { kind: 'path', path: baseline },
      current: { kind: 'path', path: current },
      threshold: 0,
    });

    assert.equal(result.match, false);
    assert.equal(result.differentPixels, 100);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runtime diff screenshot rejects overlay refs with supplied current image', async () => {
  const device = createAgentDevice({
    backend: createScreenshotBackend(() => {
      throw new Error('capture should not be called');
    }),
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions,
    policy: localCommandPolicy(),
  });

  await assert.rejects(
    () =>
      device.capture.diffScreenshot({
        baseline: { kind: 'path', path: '/tmp/baseline.png' },
        current: { kind: 'path', path: '/tmp/current.png' },
        overlayRefs: true,
      }),
    /saved-image comparisons have no live accessibility refs/,
  );
});

test('runtime diff screenshot enforces the normalized comparison pixel budget', async () => {
  const dir = mkdtempForTestSync('runtime-diff-screenshot-');
  const baseline = path.join(dir, 'baseline.png');
  const current = path.join(dir, 'current.png');
  fs.writeFileSync(baseline, solidPngBuffer(10, 1, { r: 0, g: 0, b: 0 }));
  fs.writeFileSync(current, solidPngBuffer(1, 50, { r: 255, g: 255, b: 255 }));

  try {
    const device = createAgentDevice({
      backend: createScreenshotBackend(() => {
        throw new Error('capture should not be called');
      }),
      artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
      sessions,
      policy: localCommandPolicy({ maxImagePixels: 50 }),
    });

    await assert.rejects(
      () =>
        device.capture.diffScreenshot({
          baseline: { kind: 'path', path: baseline },
          current: { kind: 'path', path: current },
        }),
      /maxImagePixels/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runtime diff screenshot keeps the screen mask on current and overlay captures', async () => {
  const dir = mkdtempForTestSync('runtime-diff-screenshot-');
  const baseline = path.join(dir, 'baseline.png');
  const diffOut = path.join(dir, 'diff.png');
  const overlayOut = path.join(dir, 'diff.current-overlay.png');
  fs.writeFileSync(baseline, solidPngBuffer(10, 10, { r: 0, g: 0, b: 0 }));

  try {
    const device = createAgentDevice({
      backend: createScreenshotBackend((outPath, options) => {
        assert.equal(options?.screenMask, 'black');
        fs.writeFileSync(outPath, solidPngBuffer(20, 20, { r: 255, g: 255, b: 255 }));
        return {
          path: outPath,
          ...(options?.overlayRefs
            ? {
                overlayRefs: [
                  {
                    ref: 'e1',
                    label: 'Continue',
                    rect: { x: 1, y: 2, width: 3, height: 4 },
                    overlayRect: { x: 2, y: 4, width: 6, height: 8 },
                    center: { x: 3, y: 4 },
                  },
                ],
              }
            : {}),
        };
      }),
      artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
      sessions,
      policy: localCommandPolicy(),
    });

    const result = await device.capture.diffScreenshot({
      baseline: { kind: 'path', path: baseline },
      current: { kind: 'live' },
      out: { kind: 'path', path: diffOut },
      threshold: 0,
      overlayRefs: true,
      screenMask: 'black',
    });

    assert.equal(result.currentOverlayPath, overlayOut);
    assert.equal(result.currentOverlayRefCount, 1);
    assert.equal(fs.existsSync(overlayOut), true);
    assert.equal(result.regions?.[0]?.currentOverlayMatches?.[0]?.ref, 'e1');
    assert.deepEqual(result.regions?.[0]?.currentOverlayMatches?.[0]?.rect, {
      x: 1,
      y: 2,
      width: 3,
      height: 4,
    });
    assert.equal(result.regions?.[0]?.currentOverlayMatches?.[0]?.regionCoveragePercentage, 12);
    const overlay = PNG.sync.read(fs.readFileSync(overlayOut));
    assert.deepEqual([overlay.width, overlay.height], [20, 20]);
    assert.deepEqual(result.normalization?.compared, { width: 10, height: 10 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createScreenshotBackend(
  captureScreenshot: (
    outPath: string,
    options?: BackendScreenshotOptions,
  ) => BackendScreenshotResult | void | Promise<BackendScreenshotResult | void>,
): AgentDeviceBackend {
  return {
    platform: 'ios',
    captureScreenshot: async (_context, outPath, options) =>
      await captureScreenshot(outPath, options),
  };
}

function solidPngBuffer(
  width: number,
  height: number,
  color: { r: number; g: number; b: number },
): Buffer {
  const png = new PNG({ width, height });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = color.r;
    png.data[i + 1] = color.g;
    png.data[i + 2] = color.b;
    png.data[i + 3] = 255;
  }
  return PNG.sync.write(png);
}

test('runtime diff refuses a screen mask for saved images before reading or capturing', async () => {
  const device = createAgentDevice({
    backend: createScreenshotBackend(() => {
      throw new Error('must not capture');
    }),
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions,
    policy: localCommandPolicy(),
  });
  await assert.rejects(
    device.capture.diffScreenshot({
      baseline: { kind: 'path', path: '/missing/baseline.png' },
      current: { kind: 'path', path: '/missing/current.png' },
      screenMask: 'black',
    }),
    { code: 'INVALID_ARGS', message: /requires a live screenshot/ },
  );
});

function screenshotFixture(matches: boolean) {
  const dir = mkdtempForTestSync('runtime-diff-screenshot-');
  const original = solidPngBuffer(10, 10, { r: 0, g: 0, b: 0 });
  const next = matches ? original : solidPngBuffer(10, 10, { r: 255, g: 255, b: 255 });
  const baseline = path.join(dir, 'diff.current-overlay.png');
  const current = path.join(dir, 'current.png');
  const diff = path.join(dir, 'diff.png');
  fs.writeFileSync(baseline, original);
  fs.writeFileSync(current, next);
  const device = createAgentDevice({
    backend: createScreenshotBackend((outPath) => {
      fs.writeFileSync(outPath, next);
      return { path: outPath };
    }),
    artifacts: createLocalArtifactAdapter({ cwd: dir }),
    sessions,
    policy: localCommandPolicy(),
  });
  return { device, baseline, current, diff, original, next };
}

test.each([
  { output: 'baseline', matches: true },
  { output: 'baseline', matches: false },
  { output: 'current', matches: true },
  { output: 'current', matches: false },
  { output: 'hard link', matches: false },
  { output: 'symlink', matches: false },
])(
  'diff screenshot preserves both inputs when out names $output (match: $matches)',
  async ({ output, matches }) => {
    const { device, baseline, current, diff, original, next } = screenshotFixture(matches);
    if (output === 'hard link') fs.linkSync(baseline, diff);
    if (output === 'symlink') fs.symlinkSync(current, diff);
    const out = output === 'baseline' ? baseline : output === 'current' ? current : diff;
    await assert.rejects(
      device.capture.diffScreenshot({
        baseline: { kind: 'path', path: baseline },
        current: { kind: 'path', path: current },
        out: { kind: 'path', path: out },
      }),
      { code: 'INVALID_ARGS' },
    );
    assert.deepEqual(fs.readFileSync(baseline), original);
    assert.deepEqual(fs.readFileSync(current), next);
  },
);

test.each([
  { matches: true, explicit: false },
  { matches: false, explicit: false },
  { matches: true, explicit: true },
  { matches: false, explicit: true },
])(
  'live diff preserves a baseline at the overlay path (match: $matches, explicit: $explicit)',
  async ({ matches, explicit }) => {
    const { device, baseline, diff, original } = screenshotFixture(matches);
    await assert.rejects(
      device.capture.diffScreenshot({
        baseline: { kind: 'path', path: baseline },
        overlayRefs: true,
        out: { kind: 'path', path: diff },
        currentOverlayOut: explicit ? { kind: 'path', path: baseline } : undefined,
      }),
      { code: 'INVALID_ARGS' },
    );
    assert.deepEqual(fs.readFileSync(baseline), original);
    assert.equal(fs.existsSync(diff), false);
  },
);

test.each([false, true])(
  'a live match removes the stale overlay (explicit: %s)',
  async (explicit) => {
    const { device, current, diff, baseline: overlay, original } = screenshotFixture(true);
    fs.writeFileSync(overlay, 'old overlay');
    fs.writeFileSync(diff, 'old diff');
    const result = await device.capture.diffScreenshot({
      baseline: { kind: 'path', path: current },
      overlayRefs: true,
      out: { kind: 'path', path: diff },
      currentOverlayOut: explicit ? { kind: 'path', path: overlay } : undefined,
    });
    assert.equal(result.match, true);
    assert.equal(fs.existsSync(overlay), false);
    assert.equal(fs.existsSync(diff), false);
    assert.deepEqual(fs.readFileSync(current), original);
  },
);

test('comparing a file with itself still removes a separate stale diff', async () => {
  const { device, baseline, diff, original } = screenshotFixture(true);
  fs.writeFileSync(diff, 'old diff');
  const result = await device.capture.diffScreenshot({
    baseline: { kind: 'path', path: baseline },
    current: { kind: 'path', path: baseline },
    out: { kind: 'path', path: diff },
  });
  assert.equal(result.match, true);
  assert.equal(fs.existsSync(diff), false);
  assert.deepEqual(fs.readFileSync(baseline), original);
});
