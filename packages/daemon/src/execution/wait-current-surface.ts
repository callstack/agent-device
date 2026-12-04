import type { DaemonResponse } from '@agent-device/kernel/contracts';
import { WAIT_REASONS } from '@agent-device/contracts/wait';
import type { SnapshotNode } from '@agent-device/kernel/snapshot';
import { recordCaptureProof } from '../core/capture-disclosure.ts';
import type { RequestCaptureProof } from '../core/capture-disclosure.ts';
import type { DaemonRequest } from '../core/daemon-request.ts';
import type { SessionState } from '../core/session-state.ts';
import { captureSnapshot } from '../core/snapshot-capture.ts';
import { normalizeType } from '@agent-device/contracts/snapshot';
import { buildRuntimeCaptureInput } from '../core/snapshot-runtime-capture-input.ts';
import type { BoundSelectorCapture } from './selector-capture-binding.ts';
import { errorResponse } from '@agent-device/kernel/contracts';

type WaitCurrentSurfaceParams = {
  req: DaemonRequest;
  logPath?: string;
  session: SessionState | undefined;
  device: SessionState['device'];
  /**
   * The wait's own request binding. The decoration capture is wait's platform execution too, so
   * it reuses the single admitted binding rather than reaching a second capture owner.
   */
  capture: BoundSelectorCapture;
  /**
   * Filled when the decoration capture is the one that had to re-activate the session app (#2682).
   * A timed-out wait still consumed that capture to describe its surface, so the repair it paid for
   * belongs to the response this module decorates.
   */
  captureProof?: RequestCaptureProof;
};

type CurrentSurfaceDetails = {
  labels: string[];
  buttons?: string[];
};

const CHROME_ROLE_MARKERS = [
  'application',
  'window',
  'tabbar',
  'scrollbar',
  'image',
  'toolbar',
  'navigationbar',
  'navigation-bar',
  'bottomnavigation',
] as const;
const CHROME_LABELS = new Set(['tab bar']);

export async function maybeWaitTimeoutSurfaceResponse(
  params: WaitCurrentSurfaceParams,
  response: DaemonResponse,
): Promise<DaemonResponse> {
  if (response.ok || !canInspectWaitSurface(response.error.details?.reason)) return response;
  // A wait whose final capture consumed the remaining budget must not fire another capture for
  // decoration. A genuinely stalled capture would repeat the hang; an ordinary deadline truncation
  // would still push the response further past the user-supplied timeout.
  if (
    response.error.details?.captureStalled === true ||
    response.error.details?.captureTruncated === true
  ) {
    return response;
  }
  const currentSurface = await inspectCurrentSurface(params).catch(() => null);
  if (!currentSurface) return response;
  return errorResponse(
    response.error.code,
    `${response.error.message}. Current surface: ${currentSurface.summary}.`,
    {
      ...(response.error.details ?? {}),
      currentSurface: currentSurface.details,
    },
  );
}

function canInspectWaitSurface(reason: unknown): boolean {
  return (
    reason === WAIT_REASONS.targetAbsent.reason || reason === WAIT_REASONS.stableTimeout.reason
  );
}

async function inspectCurrentSurface(
  params: WaitCurrentSurfaceParams,
): Promise<{ summary: string; details: CurrentSurfaceDetails } | null> {
  const flags = {
    ...params.req.flags,
    snapshotInteractiveOnly: true,
  };
  const capture = await captureSnapshot({
    device: params.device,
    session: params.session,
    flags,
    logPath: params.logPath ?? '',
    captureData: async () =>
      await params.capture(
        buildRuntimeCaptureInput({
          flags,
          logPath: params.logPath ?? '',
          meta: params.req.meta,
          session: params.session,
          snapshotScope: undefined,
        }),
      ),
  });
  recordCaptureProof(params.captureProof, capture.snapshot);
  const parentIndices = new Set(
    capture.snapshot.nodes
      .map((node) => node.parentIndex)
      .filter((parentIndex): parentIndex is number => typeof parentIndex === 'number'),
  );
  const orderedNodes = [...capture.snapshot.nodes].sort((a, b) =>
    compareSurfacePriority(a, b, parentIndices),
  );
  const labels = topSurfaceTexts(orderedNodes, 6, { includeIdentifiers: true });
  if (labels.length === 0) return null;
  const contentNodes = orderedNodes.filter((node) => !isChromeLikeNode(node));
  const summaryLabels = topSurfaceTexts(contentNodes, 4, { includeIdentifiers: false });
  const buttons = topSurfaceTexts(orderedNodes.filter(isButtonLikeNode), 4, {
    includeIdentifiers: true,
  });
  const summary = (summaryLabels.length > 0 ? summaryLabels : labels.slice(0, 4)).join(', ');
  return {
    summary,
    details: {
      labels,
      ...(buttons.length > 0 ? { buttons } : {}),
    },
  };
}

function topSurfaceTexts(
  nodes: SnapshotNode[],
  limit: number,
  options: { includeIdentifiers: boolean },
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const node of nodes) {
    const text = extractSurfaceText(node, options);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    result.push(text);
    if (result.length >= limit) break;
  }
  return result;
}

function compareSurfacePriority(a: SnapshotNode, b: SnapshotNode, parents: Set<number>): number {
  return surfacePriority(a, parents) - surfacePriority(b, parents) || compareSurfaceOrder(a, b);
}

function surfacePriority(node: SnapshotNode, parents: Set<number>): number {
  const hasHumanText = Boolean(extractSurfaceText(node, { includeIdentifiers: false }));
  // Static text states what the surface is doing — an error line, a headline — and an agent reading
  // a wait timeout needs it ahead of the header controls sitting above it on screen (#5332). A
  // labeled container leads the same way: a dialog's title names its surface, so the question text
  // inside it must not overtake it.
  const leadBonus =
    hasHumanText && !isChromeLikeNode(node) && (isStaticTextNode(node) || parents.has(node.index))
      ? -1
      : 0;
  const chromePenalty = isChromeLikeNode(node) ? 2 : 0;
  return chromePenalty + leadBonus + (hasHumanText ? 0 : 1);
}

function isStaticTextNode(node: SnapshotNode): boolean {
  const roleText = normalizeType(`${node.type ?? ''} ${node.role ?? ''} ${node.subrole ?? ''}`);
  // iOS StaticText and Android TextView. `edit` covers the EditText family; `autocomplete` covers
  // AutoCompleteTextView, an editable subclass whose normalized name carries `textview` but no `edit`.
  return (
    (roleText.includes('statictext') || roleText.includes('textview')) &&
    !roleText.includes('edit') &&
    !roleText.includes('autocomplete')
  );
}

function compareSurfaceOrder(a: SnapshotNode, b: SnapshotNode): number {
  if (a.rect && b.rect) return a.rect.y - b.rect.y || a.rect.x - b.rect.x;
  if (a.rect) return -1;
  if (b.rect) return 1;
  return (a.depth ?? 0) - (b.depth ?? 0) || a.index - b.index;
}

function extractSurfaceText(node: SnapshotNode, options: { includeIdentifiers: boolean }): string {
  const candidates = options.includeIdentifiers
    ? [node.label, node.value, node.identifier]
    : [node.label, node.value];
  const value = candidates
    .map((candidate) => (typeof candidate === 'string' ? candidate.trim() : ''))
    .find((candidate) => candidate.length > 0);
  return value ? value.replaceAll(/\s+/g, ' ').slice(0, 80) : '';
}

function isChromeLikeNode(node: SnapshotNode): boolean {
  const roleText = normalizeType(`${node.type ?? ''} ${node.role ?? ''} ${node.subrole ?? ''}`);
  const label = `${node.label ?? ''} ${node.value ?? ''}`.trim().toLowerCase();
  return (
    CHROME_ROLE_MARKERS.some((marker) => roleText.includes(marker)) ||
    CHROME_LABELS.has(label) ||
    label.endsWith('.fill')
  );
}

function isButtonLikeNode(node: SnapshotNode): boolean {
  const roleText = `${node.type ?? ''} ${node.role ?? ''} ${node.subrole ?? ''}`;
  return normalizeType(roleText).includes('button');
}
