import { test } from 'vitest';
import assert from 'node:assert/strict';
import { createAppResolutionCache } from './app-resolution-cache.ts';

test('app resolution cache returns values until the expiry boundary', () => {
  let nowMs = 1_000;
  const cache = createAppResolutionCache<string>({ ttlMs: 50, nowMs: () => nowMs });
  const scope = { platform: 'android', deviceId: 'device-a' } as const;

  assert.equal(cache.lookup(scope, 'Maps').set('com.example.maps'), 'com.example.maps');
  assert.equal(cache.lookup(scope, 'maps').get(), 'com.example.maps');

  nowMs = 1_049;
  assert.equal(cache.lookup(scope, 'Maps').get(), 'com.example.maps');

  nowMs = 1_050;
  assert.equal(cache.lookup(scope, 'Maps').get(), undefined);
  assert.equal(cache.lookup(scope, 'Maps').get(), undefined);
});

test('app resolution cache clear removes all variants for one device', () => {
  const cache = createAppResolutionCache<string>({ nowMs: () => 0 });
  const mobile = { platform: 'android', deviceId: 'device-a', variant: 'mobile' } as const;
  const tv = { platform: 'android', deviceId: 'device-a', variant: 'tv' } as const;
  const otherDevice = { platform: 'android', deviceId: 'device-b', variant: 'mobile' } as const;
  const otherPlatform = { platform: 'ios', deviceId: 'device-a', variant: 'simulator' } as const;

  cache.lookup(mobile, 'Maps').set('com.example.mobile.maps');
  cache.lookup(tv, 'Maps').set('com.example.tv.maps');
  cache.lookup(otherDevice, 'Maps').set('com.example.other.maps');
  cache.lookup(otherPlatform, 'Maps').set('com.example.ios.maps');

  cache.clear(mobile);

  assert.equal(cache.lookup(mobile, 'Maps').get(), undefined);
  assert.equal(cache.lookup(tv, 'Maps').get(), undefined);
  assert.equal(cache.lookup(otherDevice, 'Maps').get(), 'com.example.other.maps');
  assert.equal(cache.lookup(otherPlatform, 'Maps').get(), 'com.example.ios.maps');
});

test('app resolution cache invalidates before and after an operation', async () => {
  const cache = createAppResolutionCache<string>({ nowMs: () => 0 });
  const scope = { platform: 'ios', deviceId: 'device-a', variant: 'simulator' } as const;

  cache.lookup(scope, 'Maps').set('com.example.before');

  const result = await cache.invalidateWhile(scope, async () => {
    assert.equal(cache.lookup(scope, 'Maps').get(), undefined);
    cache.lookup(scope, 'Maps').set('com.example.during');
    return 'installed';
  });

  assert.equal(result, 'installed');
  assert.equal(cache.lookup(scope, 'Maps').get(), undefined);
});

test('a lookup that finishes after deployment cannot overwrite a fresh resolution', async () => {
  const cache = createAppResolutionCache<string>();
  const scope = { platform: 'ios', deviceId: 'device-a' } as const;
  const stale = await cache.invalidateWhile(scope, async () => cache.lookup(scope, 'Maps'));

  cache.lookup(scope, 'Maps').set('com.example.new');
  assert.equal(stale.set('com.example.old'), 'com.example.old');
  assert.equal(cache.lookup(scope, 'maps').get(), 'com.example.new');
});

test('device churn evicts idle lookups and a late result stays evicted', () => {
  const cache = createAppResolutionCache<string>();
  const scope = { platform: 'ios', deviceId: 'first' } as const;
  const stale = cache.lookup(scope, 'Maps');

  for (let i = 0; i < 128; i++) {
    cache.lookup({ ...scope, deviceId: String(i) }, 'Maps');
  }

  stale.set('com.example.old');
  assert.equal(cache.lookup(scope, 'Maps').get(), undefined);
});
