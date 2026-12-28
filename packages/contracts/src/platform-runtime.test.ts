import assert from 'node:assert/strict';
import { test } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import {
  localRuntimeOwner,
  narrowDeviceBinding,
  providerRuntimeInstance,
  type ProviderRuntimePrincipalField,
  providerRuntimeOwner,
  runtimeOwnerKey,
  sameRuntimeOwner,
  type BoundDeviceRuntime,
  type DeviceBinding,
  unavailableFact,
} from './platform-runtime.ts';
import { runtimeUse } from './platform-runtime-use.ts';

type TestOperations = {
  inspect: (input: Readonly<{ depth: number }>) => Promise<Readonly<{ nodes: number }>>;
  inspectFast: () => Promise<Readonly<{ nodes: number }>>;
  inspectConditional: () => Promise<Readonly<{ nodes: number }>>;
  mutate: (input: Readonly<{ value: string }>) => Promise<void>;
};

const inspectUse = runtimeUse<TestOperations>()({
  required: ['inspect'],
  preferred: ['inspectFast'],
  conditional: ['inspectConditional'],
});

function compileTimeNarrowingProof(runtime: BoundDeviceRuntime<typeof inspectUse>): void {
  const required: TestOperations['inspect'] = runtime.operations.inspect;
  const preferred: TestOperations['inspectFast'] | undefined = runtime.operations.inspectFast;
  const conditional: TestOperations['inspectConditional'] | undefined =
    runtime.operations.inspectConditional;
  void required;
  void preferred;
  void conditional;

  // @ts-expect-error An undeclared sibling operation cannot cross the selected projection.
  void runtime.operations.mutate;
  // @ts-expect-error The selected runtime is intentionally not disposable by a handler.
  void runtime[Symbol.asyncDispose];
}
void compileTimeNarrowingProof;

function compileTimeDisjointProof(): void {
  // @ts-expect-error Required and preferred keys are statically disjoint.
  runtimeUse<TestOperations>()({ required: ['inspect'], preferred: ['inspect'] });
  runtimeUse<TestOperations>()({
    required: ['inspect'],
    preferred: ['inspectFast'],
    // @ts-expect-error Preferred and conditional keys are statically disjoint.
    conditional: ['inspectFast'],
  });
}
void compileTimeDisjointProof;

test('runtime use omits an empty conditional category from shipped declarations', () => {
  const captureUse = runtimeUse<TestOperations>()({ required: ['inspect'] });

  assert.deepEqual(captureUse, { required: ['inspect'], preferred: [] });
  assert.equal('conditional' in captureUse, false);
});

test('runtime use freezes declarations and rejects dynamic overlap or duplicates', () => {
  assert.deepEqual(inspectUse, {
    required: ['inspect'],
    preferred: ['inspectFast'],
    conditional: ['inspectConditional'],
  });
  assert.ok(Object.isFrozen(inspectUse));
  assert.ok(Object.isFrozen(inspectUse.required));
  assert.ok(Object.isFrozen(inspectUse.preferred));
  assert.ok(Object.isFrozen(inspectUse.conditional));

  const dynamic = runtimeUse<TestOperations>();
  assert.throws(
    () =>
      dynamic({
        required: ['inspect'],
        preferred: ['inspect'] as unknown as readonly ['inspectFast'],
      }),
    /both required and preferred/,
  );
  assert.throws(
    () =>
      dynamic({
        required: ['inspect', 'inspect'] as const,
      }),
    /duplicate required/,
  );
  assert.throws(
    () =>
      dynamic({
        required: ['inspect'],
        preferred: ['inspectFast'],
        conditional: ['inspectFast'] as unknown as readonly ['inspectConditional'],
      }),
    /both preferred and conditional/,
  );
});

test('runtime owner keys distinguish local families and configured provider instances', () => {
  assert.equal(runtimeOwnerKey(localRuntimeOwner('apple')), 'local:apple');
  assert.notEqual(
    runtimeOwnerKey(localRuntimeOwner('web')),
    runtimeOwnerKey(providerRuntimeOwner('web', 'web')),
  );
  assert.notEqual(
    runtimeOwnerKey(providerRuntimeOwner('webdriver', 'tenant-a')),
    runtimeOwnerKey(providerRuntimeOwner('webdriver', 'tenant-b')),
  );
  assert.throws(() => providerRuntimeOwner('webdriver', '  '), /non-empty/);
  assert.notEqual(
    runtimeOwnerKey(providerRuntimeOwner('a:b', 'c')),
    runtimeOwnerKey(providerRuntimeOwner('a', 'b:c')),
  );
  assert.equal(
    sameRuntimeOwner(
      providerRuntimeOwner('webdriver', 'tenant-a'),
      providerRuntimeOwner('webdriver', 'tenant-a'),
    ),
    true,
  );
});

test('binding narrowing proves required operations and omits unavailable preferred operations', () => {
  const binding = testBinding({
    inspect: { available: true },
    inspectFast: { available: false, reason: 'owner-capability-missing' },
    inspectConditional: { available: false, reason: 'owner-capability-missing' },
    mutate: { available: true },
  });
  const runtime = narrowDeviceBinding(binding, inspectUse);

  assert.equal(runtime.operations.inspect, binding.operations.inspect);
  assert.equal(runtime.operations.inspectFast, undefined);
  assert.equal(runtime.operations.inspectConditional, undefined);
  assert.deepEqual(runtime.facts.inspectFast, {
    available: false,
    reason: 'owner-capability-missing',
  });
  assert.equal('mutate' in runtime.operations, false);
});

test('binding narrowing fails closed on unsupported or falsely advertised required operations', () => {
  const unsupported = testBinding({
    inspect: { available: false, reason: 'unsupported-device-kind' },
    inspectFast: { available: false, reason: 'owner-capability-missing' },
    inspectConditional: { available: false, reason: 'owner-capability-missing' },
    mutate: { available: true },
  });
  assert.throws(
    () => narrowDeviceBinding(unsupported, inspectUse),
    (error) => error instanceof AppError && error.code === 'UNSUPPORTED_OPERATION',
  );

  const missing = testBinding({
    inspect: { available: true },
    inspectFast: { available: false, reason: 'owner-capability-missing' },
    inspectConditional: { available: false, reason: 'owner-capability-missing' },
    mutate: { available: true },
  });
  delete (missing.operations as Partial<TestOperations>).inspect;
  assert.throws(
    () => narrowDeviceBinding(missing, inspectUse),
    (error) => error instanceof AppError && error.details?.reason === 'runtime-contract-invalid',
  );
});

test('binding narrowing requires every conditionally available operation implementation', () => {
  const binding = testBinding({
    inspect: { available: true },
    inspectFast: { available: false, reason: 'owner-capability-missing' },
    inspectConditional: { available: true },
    mutate: { available: true },
  });
  assert.equal(
    narrowDeviceBinding(binding, inspectUse).operations.inspectConditional,
    binding.operations.inspectConditional,
  );

  delete (binding.operations as Partial<TestOperations>).inspectConditional;
  assert.throws(
    () => narrowDeviceBinding(binding, inspectUse),
    (error) => error instanceof AppError && error.details?.reason === 'runtime-contract-invalid',
  );
});

test('binding narrowing treats omitted preferred and conditional facts as unavailable', () => {
  const binding = testBinding({
    inspect: { available: true },
    inspectFast: { available: true },
    inspectConditional: { available: true },
    mutate: { available: true },
  });
  delete (binding.facts.operations as Partial<DeviceBinding<TestOperations>['facts']['operations']>)
    .inspectFast;
  delete (binding.facts.operations as Partial<DeviceBinding<TestOperations>['facts']['operations']>)
    .inspectConditional;

  const runtime = narrowDeviceBinding(binding, inspectUse);
  assert.equal(runtime.facts.inspectFast.available, false);
  assert.equal(runtime.operations.inspectFast, undefined);
  assert.equal(runtime.facts.inspectConditional.available, false);
  assert.equal(runtime.operations.inspectConditional, undefined);

  delete (binding.facts.operations as Partial<DeviceBinding<TestOperations>['facts']['operations']>)
    .inspect;
  assert.throws(
    () => narrowDeviceBinding(binding, inspectUse),
    (error) => error instanceof AppError && error.details?.reason === 'runtime-contract-invalid',
  );
});

function testBinding(
  facts: DeviceBinding<TestOperations>['facts']['operations'],
): DeviceBinding<TestOperations> {
  return {
    device: {
      platform: 'android',
      id: 'emulator-5554',
      name: 'Pixel',
      kind: 'emulator',
      target: 'mobile',
      booted: true,
    },
    owner: localRuntimeOwner('android'),
    facts: {
      device: { family: 'android', kind: 'emulator', providerMode: 'local' },
      operations: facts,
    },
    operations: {
      inspect: async () => ({ nodes: 1 }),
      inspectFast: async () => ({ nodes: 1 }),
      inspectConditional: async () => ({ nodes: 1 }),
      mutate: async () => undefined,
    },
    [Symbol.asyncDispose]: async () => undefined,
  };
}

const LIMRUN_PRINCIPAL: readonly ProviderRuntimePrincipalField[] = [
  ['region', 'eu'],
  ['apiKey', 'secret-key'],
  ['attachedIos', undefined],
  ['attachedAndroid', undefined],
];

/**
 * The digest is durable: a provider descriptor written before this release names the instance its
 * runtime derived, so the pin is the contract. A change here orphans every live descriptor.
 */
test('providerRuntimeInstance keeps the digest durable descriptors carry', () => {
  assert.equal(
    providerRuntimeInstance('limrun', LIMRUN_PRINCIPAL),
    'principal-1426b5849137d86f197cdb796882e8f619e8be77eda1b424144502e1da55af29',
  );
  // The salt carries the provider, so one set of credentials is a different account elsewhere.
  assert.notEqual(
    providerRuntimeInstance('other-provider', LIMRUN_PRINCIPAL),
    providerRuntimeInstance('limrun', LIMRUN_PRINCIPAL),
  );
  // The provider is normalized as `providerRuntimeOwner` normalizes it, so one account cannot
  // arrive as two owners through spelling.
  assert.equal(
    providerRuntimeInstance(' limrun ', LIMRUN_PRINCIPAL),
    providerRuntimeInstance('limrun', LIMRUN_PRINCIPAL),
  );
  // An unset fact is the same account as an absent one, never a second instance.
  assert.equal(
    providerRuntimeInstance('limrun', LIMRUN_PRINCIPAL.slice(0, 2)),
    providerRuntimeInstance('limrun', LIMRUN_PRINCIPAL),
  );
  // No secret is readable from what travels into diagnostics and durable state.
  assert.ok(!providerRuntimeInstance('limrun', LIMRUN_PRINCIPAL).includes('secret-key'));
});

test('providerRuntimeInstance refuses a principal that cannot name one account', () => {
  assert.throws(() => providerRuntimeInstance('   ', LIMRUN_PRINCIPAL), /non-empty provider/);
  assert.throws(
    () => providerRuntimeInstance('limrun', [['apiKey', undefined]]),
    /at least one fact/,
  );
  assert.throws(
    () =>
      providerRuntimeInstance('limrun', [
        ['apiKey', 'a'],
        ['apiKey', 'b'],
      ]),
    /empty or repeated/,
  );
  assert.throws(() => providerRuntimeInstance('limrun', [['provider', 'x']]), /empty or repeated/);
  // A repeated name is refused even when one of the two is unset.
  assert.throws(
    () =>
      providerRuntimeInstance('limrun', [
        ['apiKey', undefined],
        ['apiKey', 'b'],
      ]),
    /empty or repeated/,
  );
  // JSON would move an integer-like name ahead of the declared order.
  assert.throws(() => providerRuntimeInstance('limrun', [['1', 'x']]), /must not be an integer/);
  // `__proto__` is an ordinary fact, never a prototype that drops it from the digest.
  assert.notEqual(
    providerRuntimeInstance('limrun', [['__proto__', 'a']]),
    providerRuntimeInstance('limrun', [['__proto__', 'b']]),
  );
});

test('unavailableFact freezes the cell and omits hint when none is given', () => {
  const bare = unavailableFact('unsupported-device-kind');
  const hinted = unavailableFact('unsupported-provider-mode', 'provider-owned');
  assert.deepEqual(bare, { available: false, reason: 'unsupported-device-kind' });
  assert.equal('hint' in bare, false);
  assert.deepEqual(hinted, {
    available: false,
    reason: 'unsupported-provider-mode',
    hint: 'provider-owned',
  });
  assert.equal(Object.isFrozen(bare), true);
  assert.equal(Object.isFrozen(hinted), true);
});
