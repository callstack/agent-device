import type { CommandFlags } from '@agent-device/contracts/command';
import type {
  ElementTextRuntimeOperations,
  ElementTextUnreadableReason,
} from '@agent-device/contracts/element-text-runtime';
import { isIosFamily } from '@agent-device/kernel/device';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { runtimeExecutionFromContext } from '../core/snapshot-runtime-capture-input.ts';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import type { SnapshotNode } from '@agent-device/kernel/snapshot';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { SessionSurface } from '@agent-device/contracts/session';
import {
  extractReadableText,
  prefersValueForReadableText,
} from '@agent-device/capture-kit/text-surface';
import type { BoundContextFromFlags } from '../core/context.ts';
import { resolveRectCenter } from '@agent-device/kernel/rect-center';

export type ReadElementTextAtPoint = ElementTextRuntimeOperations['readTextAtPoint'];

const SELECTOR_TEXT_READ_REASONS = {
  // The Android helper returned only a prefix, and the live read did not supply the full value.
  clipped: { reason: 'android_text_clipped', commands: ['find'] },
} as const satisfies ReasonTable<'get'>;

export async function readTextForNode(params: {
  device: DeviceInfo;
  node: SnapshotNode;
  flags: CommandFlags | undefined;
  appBundleId?: string;
  traceOutPath?: string;
  surface?: SessionSurface;
  readTextAtPoint?: ReadElementTextAtPoint;
  contextFromFlags: BoundContextFromFlags;
}): Promise<string> {
  const { device, node, flags, appBundleId, traceOutPath, surface, contextFromFlags } = params;
  const fallbackText = extractReadableText(node);
  const readTextAtPoint = params.readTextAtPoint;
  if (!readTextAtPoint) return safeFallbackText(device, node, fallbackText);
  const center = resolveRectCenter(node.rect);
  if (!center) {
    return safeFallbackText(device, node, fallbackText);
  }

  if (isIosFamily(device) && fallbackText && !prefersValueForReadableText(node.type ?? '')) {
    return fallbackText;
  }

  const context = contextFromFlags(flags, appBundleId, traceOutPath);
  const outcome = await readTextAtPoint({
    point: center,
    options: {
      appBundleId,
      surface,
      ...(device.platform === 'android' && node.identifier
        ? {
            target: { identifier: node.identifier, bundleId: node.bundleId, type: node.type },
          }
        : {}),
    },
    execution: runtimeExecutionFromContext(context),
  });
  if (outcome.status === 'read') return outcome.text;
  const fallback = safeFallbackText(device, node, fallbackText);
  emitDiagnostic({
    level: 'warn',
    phase: 'interaction_read_fallback',
    data: {
      reason: classifiedFallbackReason(outcome.reason),
      nodeRef: node.ref,
      surface,
      platform: device.platform,
    },
  });
  return fallback;
}

function safeFallbackText(device: DeviceInfo, node: SnapshotNode, text: string): string {
  if (device.platform === 'android' && node.textClipped) {
    throw new AppError('COMMAND_FAILED', 'Android text value was clipped by the snapshot helper', {
      reason: SELECTOR_TEXT_READ_REASONS.clipped.reason,
    });
  }
  return text;
}

function classifiedFallbackReason(reason: ElementTextUnreadableReason): string {
  switch (reason) {
    case 'no-text-at-point':
      return 'no_text_at_point';
    default: {
      const unhandled: never = reason;
      return unhandled;
    }
  }
}
