import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SnapshotNode } from '@agent-device/kernel/snapshot';
import {
  type ElementTextReadOutcome,
  type ReadTextAtPointInput,
  elementTextRead,
} from '@agent-device/contracts/element-text-runtime';
import { readTextForNode } from '../selector-text-runtime.ts';

const diagnostic = vi.hoisted(() => ({ emitDiagnostic: vi.fn() }));
vi.mock('@agent-device/host-kit/diagnostics', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/host-kit/diagnostics')>()),
  emitDiagnostic: diagnostic.emitDiagnostic,
}));

/**
 * Bound at the seam the handler consumes (the runtime's `readTextAtPoint` operation), never at
 * `-device/device-selection/dispatch-resolve`: `get` is migrated, so the live read reaches this fake through the request
 * binding rather than through the legacy dispatcher.
 */
const readTextAtPoint = vi.fn(
  async (_input: ReadTextAtPointInput): Promise<ElementTextReadOutcome> =>
    elementTextRead('backend-text'),
);

function node(overrides: Partial<SnapshotNode>): SnapshotNode {
  return {
    ref: 'e1',
    index: 0,
    rect: { x: 0, y: 0, width: 100, height: 40 },
    ...overrides,
  } as SnapshotNode;
}

const baseParams = {
  device: { platform: 'ios' } as never,
  flags: undefined,
  contextFromFlags: () => ({}) as never,
  readTextAtPoint,
};

describe('readTextForNode', () => {
  beforeEach(() => {
    readTextAtPoint.mockClear();
    diagnostic.emitDiagnostic.mockClear();
  });

  it('returns snapshot text without a live read for non-editable nodes', async () => {
    const text = await readTextForNode({
      ...baseParams,
      node: node({ type: 'button', label: 'General' }),
    });
    expect(text).toBe('General');
    expect(readTextAtPoint).not.toHaveBeenCalled();
  });

  it('still re-reads live for editable text inputs (live value may exceed snapshot)', async () => {
    const text = await readTextForNode({
      ...baseParams,
      node: node({ type: 'textfield', value: 'snap' }),
    });
    expect(readTextAtPoint).toHaveBeenCalledOnce();
    expect(text).toBe('backend-text');
  });

  it('reads at the resolved node center', async () => {
    await readTextForNode({ ...baseParams, node: node({ type: 'textfield', value: 'snap' }) });
    expect(readTextAtPoint.mock.calls[0]?.[0].point).toEqual({ x: 50, y: 20 });
  });

  it('re-reads when the snapshot node has no readable text', async () => {
    await readTextForNode({ ...baseParams, node: node({ type: 'other' }) });
    expect(readTextAtPoint).toHaveBeenCalledOnce();
  });

  it('returns snapshot text without a live read when the node has no resolvable center', async () => {
    const text = await readTextForNode({
      ...baseParams,
      node: node({ type: 'button', label: 'General', rect: undefined }),
    });
    expect(text).toBe('General');
    expect(readTextAtPoint).not.toHaveBeenCalled();
  });

  it('does NOT skip the live read on non-iOS platforms (value-first read semantics differ)', async () => {
    for (const platform of ['android', 'macos', 'linux'] as const) {
      readTextAtPoint.mockClear();
      const text = await readTextForNode({
        ...baseParams,
        device: { platform } as never,
        node: node({ type: 'button', label: 'General' }),
      });
      expect(readTextAtPoint).toHaveBeenCalledOnce();
      expect(text).toBe('backend-text');
    }
  });

  // The preferred-operation absence row: an owner whose facts advertise no live read answers
  // entirely from the captured tree. That is the complete required path, not a fallback.
  it('answers from the captured tree when the bound owner exposes no live read', async () => {
    const text = await readTextForNode({
      ...baseParams,
      readTextAtPoint: undefined,
      node: node({ type: 'textfield', value: 'snap' }),
    });
    expect(text).toBe('snap');
    expect(readTextAtPoint).not.toHaveBeenCalled();
  });

  // ADR 0019 §2: the ONLY fallbacks are the contract's classified reasons.
  it('falls back to the captured tree for the classified reason no-text-at-point', async () => {
    readTextAtPoint.mockResolvedValueOnce({
      status: 'unreadable',
      reason: 'no-text-at-point',
    });
    const text = await readTextForNode({
      ...baseParams,
      node: node({ type: 'textfield', value: 'snap' }),
    });
    expect(text).toBe('snap');
    expect(diagnostic.emitDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({ phase: 'interaction_read_fallback' }),
    );
  });

  it('refuses a clipped Android prefix before reporting a fallback', async () => {
    readTextAtPoint.mockResolvedValueOnce({ status: 'unreadable', reason: 'no-text-at-point' });
    await expect(
      readTextForNode({
        ...baseParams,
        device: { platform: 'android' } as never,
        node: node({ type: 'android.widget.EditText', value: 'prefix', textClipped: true }),
      }),
    ).rejects.toMatchObject({ details: { reason: 'android_text_clipped' } });
    expect(diagnostic.emitDiagnostic).not.toHaveBeenCalled();
  });

  it('classifies a blank live read as no-text-at-point rather than reading blank text', async () => {
    readTextAtPoint.mockResolvedValueOnce(elementTextRead('   '));
    const text = await readTextForNode({
      ...baseParams,
      node: node({ type: 'textfield', value: 'snap' }),
    });
    expect(text).toBe('snap');
  });

  // The retired generic catch: an unclassified failure must NOT become "this element has no
  // text". It propagates, so a runner/helper failure can never be answered from a stale tree.
  it('propagates an unexpected live-read failure instead of falling back', async () => {
    readTextAtPoint.mockRejectedValueOnce(new Error('runner transport closed'));
    await expect(
      readTextForNode({ ...baseParams, node: node({ type: 'textfield', value: 'snap' }) }),
    ).rejects.toThrow(/runner transport closed/);
  });
});

describe('Android text identity', () => {
  it('carries the selected resource identity into the live read', async () => {
    readTextAtPoint.mockClear();
    await readTextForNode({
      ...baseParams,
      device: { platform: 'android' } as never,
      node: node({
        type: 'android.widget.TextView',
        identifier: 'window-state',
        bundleId: 'com.example',
        label: 'portrait',
      }),
    });
    expect(readTextAtPoint.mock.calls[0]?.[0].options?.target).toEqual({
      identifier: 'window-state',
      bundleId: 'com.example',
      type: 'android.widget.TextView',
    });
  });
});
