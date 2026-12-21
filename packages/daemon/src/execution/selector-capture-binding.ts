import { isIosNonAppSurface } from '@agent-device/contracts/session';
import type { PlatformRequestScope } from '@agent-device/contracts/platform-runtime-host';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import type { DaemonPlatformServices } from '../core/platform-services.ts';
import type { ElementTextRuntimeOperations } from '@agent-device/contracts/element-text-runtime';
import { resolveSelectorCaptureRuntimePlan } from '@agent-device/contracts/platform-runtime-operations';
import type { FindTextRuntimeOperations } from '@agent-device/contracts/selector-observation-runtime';
import type {
  CaptureSnapshotInput,
  SnapshotResult,
} from '@agent-device/contracts/snapshot-runtime';
import type {
  BindDeviceRuntime,
  InspectDeviceRuntimeFacts,
} from '../core/request-runtime-binding.ts';
import { admitAndBindSnapshotCapture } from '../core/snapshot-runtime-binding.ts';
import type { SessionState } from '../core/session-state.ts';

/** The selector commands that resolve their targets from the shared request-bound capture seam. */
export type SelectorCaptureCommand = 'find' | 'get' | 'is' | 'wait';

/**
 * One request's bound accessibility capture. Selector commands capture repeatedly under one
 * binding (polling, sparse recovery), so the operation is parametrized by intent rather than
 * frozen at bind time.
 */
export type BoundSelectorCapture = (input: CaptureSnapshotInput) => Promise<SnapshotResult>;

/**
 * The owner's live element-text read, when its facts advertise one. Optional because it is a
 * PREFERRED operation: every selector read's required path answers from the captured tree, so an
 * owner without it still executes the command completely (ADR 0019 §2).
 */
export type BoundSelectorRead = ElementTextRuntimeOperations['readTextAtPoint'];

/** Optional operations appear only for the command intent that declared them. */
export type BoundSelectorFindText = FindTextRuntimeOperations['findText'];

export type BoundSelectorOperations = Readonly<{
  capture: BoundSelectorCapture;
  readText?: BoundSelectorRead;
  findText?: BoundSelectorFindText;
}>;

export type ResolvedSelectorCapture =
  | Readonly<{ ok: true; operations: BoundSelectorOperations }>
  | Readonly<{ ok: false; response: DaemonResponse }>;

/**
 * The selector family's entry to the shared admit-then-bind path: it contributes the
 * active-app plan and its command name for the refusal wording, and inherits one inspection,
 * refusal-before-bind, and one binding. A sibling unit migrates by naming its command here.
 */
export async function resolveBoundSelectorCapture(
  params: Readonly<{
    command: SelectorCaptureCommand;
    requestScope: PlatformRequestScope;
    device: SessionState['device'];
    session: SessionState | undefined;
    sessionAddress: string | undefined;
    inspectFacts?: InspectDeviceRuntimeFacts;
    platformServices: DaemonPlatformServices;
    bindDevice?: BindDeviceRuntime;
  }>,
): Promise<ResolvedSelectorCapture> {
  const bound = await admitAndBindSnapshotCapture({
    ...params,
    plan: resolveSelectorCaptureRuntimePlan({
      hasActiveApp:
        params.session?.appBundleId !== undefined || isIosNonAppSurface(params.session?.surface),
      intent: selectorCaptureIntent(params.command),
    }),
    readinessScope: params.session ? undefined : params.requestScope,
  });
  if (!bound.ok) return bound;
  // The read is present only when the admitted owner advertised it; its absence is not a failure
  // and not a fallback — every selector read's required path answers from the captured tree.
  return {
    ok: true,
    operations: {
      capture: bound.capture,
      ...(bound.readTextAtPoint ? { readText: bound.readTextAtPoint } : {}),
      ...(bound.findText ? { findText: bound.findText } : {}),
    },
  };
}

function selectorCaptureIntent(
  command: SelectorCaptureCommand,
): 'capture-only' | 'element-text' | 'wait-observation' {
  switch (command) {
    case 'is':
      return 'capture-only';
    case 'find':
    case 'get':
      return 'element-text';
    case 'wait':
      return 'wait-observation';
  }
}
