import assert from 'node:assert/strict';
import { afterEach, test } from 'vitest';
import { bindRevylApplicationLifecycle } from './lifecycle.ts';
import {
  revylLease,
  startRevylFixtureBackend,
  type RevylFixtureBackend,
} from './revyl-backend.fixtures.ts';

const openBackends: RevylFixtureBackend[] = [];

afterEach(async () => {
  await Promise.all(openBackends.splice(0).map((fixture) => fixture.close()));
});

async function liveInteractor(platform: 'ios' | 'android') {
  const fixture = await startRevylFixtureBackend();
  openBackends.push(fixture);
  const runtime = fixture.createRuntime();
  await runtime.leaseLifecycle?.allocate?.(revylLease(platform));
  const device = (
    await runtime.deviceInventoryProvider?.({
      leaseProvider: 'revyl',
      leaseId: 'lease-1',
      platform,
    })
  )?.[0];
  if (!device) throw new Error('Expected the live session to be listed.');
  return { fixture, runtime, device };
}

function relaunchInput(app: string) {
  return {
    target: app,
    positionals: [app],
    appBundleId: app,
    surface: 'app' as const,
    hasExistingSession: true,
    relaunch: true,
    prewarmRunnerBeforeOpen: false,
    enableTestIme: false,
    stateDir: '/tmp',
    execution: { requestId: 'request-1' },
  };
}

/**
 * This drives the real lifecycle binding rather than the interactor alone: the relaunch ends the
 * running app itself, so the `close <app>` guard never sees an app the session did not launch.
 */
test('a relaunch open into another app ends the running app, then launches', async () => {
  const { fixture, runtime, device } = await liveInteractor('ios');
  const launched = runtime.getInteractor(device);
  if (!launched) throw new Error('Expected a live session interactor.');
  await launched.open('com.example.app');
  const before = fixture.paths().length;

  const lifecycle = bindRevylApplicationLifecycle({
    device,
    signal: new AbortController().signal,
    getInteractor: (target, runner) => runtime.getInteractor(target, runner),
  });

  await lifecycle.openApplication(relaunchInput('com.other.app'));

  const actions = fixture
    .paths()
    .slice(before)
    .map((request) => request.split('/').at(-1)!);
  assert.deepEqual(actions, ['kill_app', 'launch']);
  assert.deepEqual(fixture.bodyFor('launch'), { bundle_id: 'com.other.app' });
});

test('a relaunch on a fresh session needs no earlier launch', async () => {
  const { fixture, runtime, device } = await liveInteractor('ios');
  const lifecycle = bindRevylApplicationLifecycle({
    device,
    signal: new AbortController().signal,
    getInteractor: (target, runner) => runtime.getInteractor(target, runner),
  });

  const before = fixture.paths().length;

  await lifecycle.openApplication(relaunchInput('com.example.app'));

  assert.deepEqual(
    fixture
      .paths()
      .slice(before)
      .map((request) => request.split('/').at(-1)),
    ['kill_app', 'launch'],
  );
});

async function lifecycleActions(
  input: Parameters<ReturnType<typeof bindRevylApplicationLifecycle>['openApplication']>[0],
) {
  const { fixture, runtime, device } = await liveInteractor('ios');
  const lifecycle = bindRevylApplicationLifecycle({
    device,
    signal: new AbortController().signal,
    getInteractor: (target, runner) => runtime.getInteractor(target, runner),
  });
  const before = fixture.paths().length;
  await lifecycle.openApplication(input);
  return {
    fixture,
    actions: fixture
      .paths()
      .slice(before)
      .map((request) => request.split('/').at(-1)),
  };
}

test('open <app> <url> on a relaunch ends the app, launches it, then opens the URL', async () => {
  const { fixture, actions } = await lifecycleActions({
    ...relaunchInput('com.example.app'),
    positionals: ['com.example.app', 'myapp://checkout/42'],
  });
  assert.deepEqual(actions, ['kill_app', 'launch', 'open_url']);
  assert.deepEqual(fixture.bodyFor('open_url'), { url: 'myapp://checkout/42' });
});

test('open <app> --launch-url launches the app, then opens the URL through the URL action', async () => {
  const { fixture, actions } = await lifecycleActions({
    ...relaunchInput('com.example.app'),
    relaunch: false,
    runtimeLaunchUrl: 'myapp://checkout/42',
  });
  assert.deepEqual(actions, ['launch', 'open_url']);
  assert.deepEqual(fixture.bodyFor('launch'), { bundle_id: 'com.example.app' });
  assert.deepEqual(fixture.bodyFor('open_url'), { url: 'myapp://checkout/42' });
});

test('open <url> reaches the running app through the URL action alone', async () => {
  const { actions } = await lifecycleActions({
    ...relaunchInput('com.example.app'),
    target: 'myapp://checkout/42',
    positionals: ['myapp://checkout/42'],
    relaunch: false,
  });
  assert.deepEqual(actions, ['open_url']);
});

test('the lifecycle refuses a close naming another app, even when the command resolves to it', async () => {
  const { fixture, runtime, device } = await liveInteractor('ios');
  const launched = runtime.getInteractor(device);
  if (!launched) throw new Error('Expected a live session interactor.');
  await launched.open('com.example.app');

  const lifecycle = bindRevylApplicationLifecycle({
    device,
    signal: new AbortController().signal,
    getInteractor: (target, runner) => runtime.getInteractor(target, runner),
  });
  await assert.rejects(
    () =>
      lifecycle.closeApplication({
        positionals: ['com.unrelated.app'],
        appBundleId: 'com.unrelated.app',
        surface: 'app',
        execution: { requestId: 'request-2' },
      }),
    (error: unknown) =>
      isUnsupportedProviderMode(error),
  );
  assert.equal(
    fixture.paths().some((request) => request.endsWith('/kill_app')),
    false,
  );
});

test('a relaunch with launch arguments is refused before the app is ended', async () => {
  for (const positionals of [['com.example.app'], ['com.example.app', 'myapp://checkout/42']]) {
    const { fixture, runtime, device } = await liveInteractor('ios');
    const lifecycle = bindRevylApplicationLifecycle({
      device,
      signal: new AbortController().signal,
      getInteractor: (target, runner) => runtime.getInteractor(target, runner),
    });
    const before = fixture.paths().length;
    await assert.rejects(
      lifecycle.openApplication({
        ...relaunchInput('com.example.app'),
        positionals,
        execution: { requestId: 'request-1', launchArgs: ['--seed', '1'] },
      }),
      (error: unknown) =>
        isUnsupportedProviderMode(error),
    );
    assert.equal(fixture.paths().length, before);
  }
});

function isUnsupportedProviderMode(error: unknown): boolean {
  const { code, details } = error as { code?: string; details?: { reason?: string } };
  return code === 'UNSUPPORTED_OPERATION' && details?.reason === 'unsupported-provider-mode';
}
