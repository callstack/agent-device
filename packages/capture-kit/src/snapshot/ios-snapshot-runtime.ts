import {
  attachSnapshotTextInputGeometry,
  attachSnapshotCompleteTree,
  attachSnapshotViewportEvidence,
  type SnapshotTextInputGeometry,
} from '@agent-device/contracts/snapshot-private-evidence';
import { isFillableType, normalizeType } from '@agent-device/contracts/snapshot';
import { stampSnapshotIdentity } from '@agent-device/contracts/snapshot-producers';
import {
  IosSnapshotEngineError,
  publishIosSnapshot,
  toIosSnapshotEngineErrorDetails,
} from '../ios-snapshot-engine/index.ts';
import { createIosSnapshotRequest, deriveIosCaptureHint } from '../ios-snapshot-planning.ts';
import type {
  IosAcquisitionResidue,
  IosSnapshotFact,
  IosSnapshotInput,
  IosSnapshotAcquisitionFacts,
} from '@agent-device/contracts/ios-snapshot';
import type {
  SnapshotOptions,
  SnapshotResult,
  SnapshotRuntimeAcquiredResult,
} from '@agent-device/contracts/interactor-types';
import { AppError } from '@agent-device/kernel/errors';
import { isPositiveFiniteRect, snapshotViewportSizeFrom } from '@agent-device/kernel/rect';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';

const IOS_SNAPSHOT_FACT_WARNINGS: Partial<Record<IosSnapshotFact, string>> = {
  'acquisition-depth':
    'iOS snapshot acquisition does not report hierarchy completeness; provider-side depth or child limits may omit nodes.',
  hittability:
    'iOS snapshot acquisition does not provide hittability evidence; regular snapshots omit unverified hittability while raw snapshots preserve supplied facts.',
  truncation:
    'iOS snapshot acquisition does not expose truncation metadata; tree completeness is not independently verified.',
};

function retainCompleteTree(
  nodes: RawSnapshotNode[],
  acquired: SnapshotRuntimeAcquiredResult,
  request: ReturnType<typeof createIosSnapshotRequest>,
  options?: Readonly<Omit<SnapshotOptions, 'signal'>>,
) {
  if (
    request.projection === 'regular' &&
    (request.depth !== null || options?.foregroundOwnerProof !== undefined) &&
    hasCompleteAcquisition(acquired.acquisition)
  ) {
    if (request.depth !== null) attachSnapshotCompleteTree(nodes, acquired.acquisition.nodes);
    // The receiver needs the original tree only until dispatch. Keep it off session nodes.
    if (options?.foregroundOwnerProof)
      attachSnapshotCompleteTree(options.foregroundOwnerProof, acquired.acquisition.nodes);
  }
}
export function presentIosSnapshotAcquisition(
  acquired: SnapshotRuntimeAcquiredResult,
  options?: Readonly<Omit<SnapshotOptions, 'signal'>>,
): SnapshotResult {
  const request = createIosSnapshotRequest({
    raw: options?.raw,
    interactiveOnly: options?.interactiveOnly,
    depth: options?.depth,
    scope: options?.scope,
    customActions: options?.customActions,
    acquisitionIntent: acquired.acquisition.intent,
  });
  const input = iosSnapshotInput(acquired, request);

  try {
    const textInputGeometry = acquiredTextInputGeometry(acquired.acquisition);
    const presentation = publishIosSnapshot(input, request);
    // A local box can validate the fold without establishing a screen-coordinate origin.
    const validatedViewport =
      acquired.acquisition.viewport.kind === 'reported'
        ? snapshotViewportSizeFrom(presentation.validatedViewport)
        : undefined;
    const nodes = [...presentation.payload.nodes];
    attachSnapshotViewportEvidence(nodes, acquired.acquisition.viewport);
    if (textInputGeometry) attachSnapshotTextInputGeometry(nodes, textInputGeometry);
    retainCompleteTree(nodes, acquired, request, options);
    return stampSnapshotIdentity(
      {
        ...(presentation.qualityNotes ? { qualityNotes: presentation.qualityNotes } : {}),
        nodes,
        ...(acquired.acquisition.keyboard ? { keyboard: acquired.acquisition.keyboard } : {}),
        comparisonIdentity: presentation.comparisonIdentity,
        ...(acquired.acquisition.truncated === undefined
          ? {}
          : { truncated: acquired.acquisition.truncated }),
        ...(validatedViewport ? { viewport: validatedViewport } : {}),
        ...(presentation.presentedSurface
          ? { presentedSurface: presentation.presentedSurface }
          : {}),
        ...snapshotWarnings(acquired.acquisition.residue),
      },
      { backend: 'xctest', producer: acquired.acquisition.producer },
    );
  } catch (error) {
    throwIosSnapshotPresentationError(error);
  }
}

function iosSnapshotInput(
  acquired: SnapshotRuntimeAcquiredResult,
  request: ReturnType<typeof createIosSnapshotRequest>,
): IosSnapshotInput {
  const hint = deriveIosCaptureHint(request);
  if (acquired.acquisition.intent === 'full') {
    return {
      stage: 'acquired',
      acquisition: {
        ...acquired.acquisition,
        intent: 'full',
        hint: { ...hint, acquisitionIntent: 'full' },
      },
    };
  }
  return {
    stage: 'acquired',
    acquisition: {
      ...acquired.acquisition,
      intent: 'surface-observation',
      hint: { ...hint, acquisitionIntent: 'surface-observation' },
    },
  };
}

function snapshotWarnings(residue: readonly IosAcquisitionResidue[]): { warnings?: string[] } {
  const warnings = new Set(
    residue.flatMap((entry) => {
      if (entry.kind === 'missing-viewport') {
        return [
          `iOS snapshot acquisition did not provide a valid viewport (${entry.reason}); retry with --raw to inspect the acquired tree, while regular presentation requires viewport evidence.`,
        ];
      }
      if (entry.kind === 'collapsed-tab-bar-probe-failed') {
        return [
          `iOS snapshot could not read the tabs of a collapsed tab bar (${entry.reason}); the bar is listed without its tabs.${entry.reason === 'budget-exhausted' ? '' : ' Retry the snapshot.'}`,
        ];
      }
      if (entry.kind !== 'unavailable-fact') return [];
      const warning = IOS_SNAPSHOT_FACT_WARNINGS[entry.fact];
      return warning ? [warning] : [];
    }),
  );
  return warnings.size === 0 ? {} : { warnings: [...warnings] };
}

function throwIosSnapshotPresentationError(error: unknown): never {
  if (!(error instanceof IosSnapshotEngineError)) throw error;
  const details = toIosSnapshotEngineErrorDetails(error);
  const hint =
    error.reason === 'missing-viewport' || error.reason === 'invalid-viewport'
      ? 'Use snapshot --raw to inspect the acquired iOS tree; regular presentation requires valid viewport evidence.'
      : undefined;
  throw new AppError(
    'COMMAND_FAILED',
    error.message,
    { ...details, ...(hint ? { hint } : {}) },
    error,
  );
}

function hasCompleteAcquisition(acquisition: IosSnapshotAcquisitionFacts): boolean {
  return (
    acquisition.intent === 'full' &&
    acquisition.truncated === false &&
    acquisition.nodes.length > 0 &&
    !acquisition.residue.some(
      (entry) =>
        entry.kind === 'provider-pruned' ||
        entry.kind === 'truncated' ||
        (entry.kind === 'unavailable-fact' && entry.fact === 'acquisition-depth'),
    )
  );
}

function acquiredTextInputGeometry(
  acquisition: IosSnapshotAcquisitionFacts,
): SnapshotTextInputGeometry | undefined {
  if (!hasCompleteAcquisition(acquisition)) return undefined;
  return collectIosTextInputGeometry(acquisition.nodes);
}

export function collectIosTextInputGeometry(
  nodes: readonly RawSnapshotNode[],
): SnapshotTextInputGeometry | undefined {
  const rects = [];
  for (const node of nodes) {
    const input = [node.type, node.role].some((type) => {
      if (!type) return false;
      const normalized = normalizeType(type).replaceAll(/[-_ ]/g, '');
      return (
        normalized !== '' &&
        (isFillableType(normalized, 'ios') ||
          normalized === 'textbox' ||
          normalized === 'searchbox')
      );
    });
    if (!input) continue;
    if (
      node.rect &&
      Object.values(node.rect).every(Number.isFinite) &&
      node.rect.width >= 0 &&
      node.rect.height >= 0 &&
      (node.rect.width === 0 || node.rect.height === 0)
    )
      continue;
    if (!isPositiveFiniteRect(node.rect)) return undefined;
    rects.push({ ...node.rect });
  }
  return { rects };
}
