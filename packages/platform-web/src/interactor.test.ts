import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createWebInteractor } from './interactor.ts';
import { AppError } from '@agent-device/kernel/errors';
import { withWebProvider } from './provider.ts';
import { makeWebProvider } from './__tests__/test-utils.ts';
import { createWebHostStub } from './toolbox.fixtures.ts';

test('web interactor delegates first-slice operations to the scoped provider', async () => {
  const calls: string[] = [];
  const provider = makeWebProvider({
    async open(target, options) {
      calls.push(`open:${target}:${options?.url ?? ''}`);
    },
    async close(target) {
      calls.push(`close:${target ?? ''}`);
    },
    async snapshot(options) {
      calls.push(`snapshot:${options?.scope ?? ''}`);
      return {
        nodes: [{ index: 0, role: 'button', label: 'Submit' }],
        truncated: true,
      };
    },
    async screenshot(outPath, options) {
      calls.push(`screenshot:${outPath}:${options?.fullscreen === true}`);
    },
    async setViewport(width, height) {
      calls.push(`viewport:${width}:${height}`);
    },
    async click(x, y) {
      calls.push(`click:${x}:${y}`);
    },
    async hover(x, y) {
      calls.push(`hover:${x}:${y}`);
    },
    async fill(x, y, text, options) {
      calls.push(`fill:${x}:${y}:${text}:${options?.delayMs ?? 0}`);
    },
    async typeText(text, options) {
      calls.push(`type:${text}:${options?.delayMs ?? 0}`);
    },
    async scroll(direction, options) {
      calls.push(`scroll:${direction}:${options?.pixels ?? options?.amount ?? ''}`);
    },
  });

  const snapshot = await withWebProvider(provider, async () => {
    const interactor = await createWebInteractor(createWebHostStub().toolbox);
    await interactor.open('https://example.test');
    await interactor.open('app-shell', { url: 'https://example.test/deep' });
    await interactor.close('app-shell');
    await interactor.tap(10, 20);
    await interactor.hover?.(30, 40);
    await interactor.focus(11, 21);
    await interactor.fill(12, 22, 'hello', 5);
    await interactor.type('world', 6);
    await interactor.scroll('down', { pixels: 400 });
    await interactor.screenshot('/tmp/web.png', { fullscreen: true });
    await interactor.setViewport?.(1280, 900);
    return await interactor.snapshot({ scope: 'main' });
  });

  assert.deepEqual(calls, [
    'open:https://example.test:',
    'open:https://example.test/deep:https://example.test/deep',
    'close:app-shell',
    'click:10:20',
    'hover:30:40',
    'click:11:21',
    'fill:12:22:hello:5',
    'type:world:6',
    'scroll:down:400',
    'screenshot:/tmp/web.png:true',
    'viewport:1280:900',
    'snapshot:main',
  ]);
  if ('stage' in snapshot) throw new Error('Web snapshot must be presented');
  assert.equal(snapshot.backend, 'web');
  assert.equal(snapshot.truncated, true);
  assert.deepEqual(snapshot.nodes, [{ index: 0, role: 'button', label: 'Submit' }]);
});

test('web interactor forwards the delay and the request signal to every text entry', async () => {
  const { signal } = new AbortController();
  const received: unknown[] = [];
  const provider = makeWebProvider({
    fill: async (_x, _y, _text, options) => void received.push(options),
    fillRef: async (_ref, _text, options) => void received.push(options),
    typeText: async (_text, options) => void received.push(options),
  });
  const { toolbox } = createWebHostStub();
  const interactor = await createWebInteractor(toolbox, provider, undefined, signal);

  await interactor.fill(1, 2, 'a', 5);
  await interactor.fillRef?.('@e2', 'a', 5);
  await interactor.type('a', 5);

  assert.equal(received.length, 3);
  for (const options of received) assert.deepEqual(options, { delayMs: 5, signal });
});

test('web interactor reports hover unsupported when the provider lacks it', async () => {
  await withWebProvider(makeWebProvider(), async () => {
    const interactor = await createWebInteractor(createWebHostStub().toolbox);
    assert.equal(interactor.tapRef, undefined);
    assert.equal(interactor.hover, undefined);
    assert.equal(interactor.hoverRef, undefined);
    assert.equal(interactor.fillRef, undefined);
  });
});

// `press --double` refuses through the absent mechanic, so the interactor the daemon composes for a
// web session must carry no fused double-click of its own.
test('web interactor carries no fused double-click mechanic', async () => {
  await withWebProvider(makeWebProvider(), async () => {
    const interactor = await createWebInteractor(createWebHostStub().toolbox);

    assert.equal(interactor.doubleTap, undefined);
  });
});

test('web interactor reports unsupported operations explicitly', async () => {
  const interactor = await createWebInteractor(createWebHostStub().toolbox);

  await assert.rejects(
    () => interactor.back(),
    (error: unknown) =>
      error instanceof AppError &&
      error.code === 'UNSUPPORTED_OPERATION' &&
      error.message === 'back is not supported on web',
  );
});
