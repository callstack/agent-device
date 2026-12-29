import { buildIosSnapshotPresentationKey } from '../ios-snapshot-planning.ts';
import type { IosSnapshotInput, IosSnapshotRequest } from '@agent-device/contracts/ios-snapshot';
import type { Rect, RawSnapshotNode } from '@agent-device/kernel/snapshot';
import { markIosFloatingBarAreas, markIosInnerSwitches } from './geometry.ts';
import { buildIosInteractiveSnapshotPresentation } from './semantic-index.ts';
import { resolveViewportEvidence, validateIosPayload } from './invariants.ts';
import type { IosSnapshotEnginePresentation, IosSnapshotFoldPolicy } from './types.ts';
import { IosSnapshotEngineError } from './types.ts';

export function presentIosRunnerSnapshot(
  input: Extract<IosSnapshotInput, { stage: 'presented' }>,
  request: IosSnapshotRequest,
  foldPolicy: IosSnapshotFoldPolicy = 'cursor-projected',
): IosSnapshotEnginePresentation {
  validateRunnerRequest(input, request);
  const projection = input.validation.presentationKey.projection;
  const viewport =
    projection === 'regular' ? resolveViewportEvidence(input.validation.viewport) : undefined;
  const hittabilityAvailable = input.validation.hittability.kind === 'available';
  const payloadValidation = validateRunnerPayloads(
    input,
    projection,
    viewport,
    foldPolicy,
    hittabilityAvailable,
  );
  // The runner sends the whole tree as the quality payload
  // when it applies scope or a regular depth cut.
  const { payload, qualityPayload } = input.presentation;
  const tree = qualityPayload
    ? { whole: qualityPayload.nodes, reduced: payload.nodes }
    : { whole: payload.nodes };
  const withBars = markIosFloatingBarAreas(tree);
  // The switch inside a wider one is measured on iPhone and iPad, which project by cursor.
  const marked =
    foldPolicy === 'cursor-projected' ? markIosInnerSwitches(withBars, tree.whole) : withBars;
  const compacted = compactRunnerPayload(marked, projection, request);
  const validationStats = compacted.compacted
    ? validateRunnerOutput(
        compacted.nodes,
        projection,
        viewport,
        foldPolicy,
        hittabilityAvailable,
        payloadValidation,
      )
    : payloadValidation;
  return {
    nodes: compacted.nodes,
    ...(viewport ? { validatedViewport: viewport } : {}),
    ...(qualityPayload ? { qualityNodes: [...qualityPayload.nodes] } : {}),
    presentedIndexesBySourceIndex: compacted.presentedIndexesBySourceIndex,
    stats: {
      presentedNodeCount: compacted.nodes.length,
      sourceNodeCount: payload.nodes.length,
      parentClipLookups: validationStats.parentClipLookups,
      modalContainedNodeCount: 0,
    },
  };
}

function validateRunnerRequest(
  input: Extract<IosSnapshotInput, { stage: 'presented' }>,
  request: IosSnapshotRequest,
): void {
  const expectedKey = buildIosSnapshotPresentationKey(request);
  if (!presentationKeysEqual(expectedKey, input.validation.presentationKey)) {
    throw new IosSnapshotEngineError(
      'projection-mismatch',
      'presented iOS snapshot does not match the requested presentation key',
      { projection: input.validation.presentationKey.projection },
    );
  }
  if (input.presentation.intent !== request.acquisitionIntent) {
    throw new IosSnapshotEngineError(
      'projection-mismatch',
      'presented iOS snapshot does not match the requested acquisition intent',
      { field: 'acquisitionIntent' },
    );
  }
}

function validateRunnerPayloads(
  input: Extract<IosSnapshotInput, { stage: 'presented' }>,
  projection: 'regular' | 'raw',
  viewport: Rect | undefined,
  foldPolicy: IosSnapshotFoldPolicy,
  hittabilityAvailable: boolean,
): { parentClipLookups: number } {
  const payloadValidation = validateIosPayload(
    input.presentation.payload.nodes,
    'runner-payload',
    projection,
    viewport,
    foldPolicy,
    hittabilityAvailable,
  );
  if (input.presentation.qualityPayload) {
    try {
      validateIosPayload(
        input.presentation.qualityPayload.nodes,
        'runner-quality-payload',
        projection,
        viewport,
        foldPolicy,
        hittabilityAvailable,
      );
    } catch (error) {
      if (error instanceof IosSnapshotEngineError) {
        throw new IosSnapshotEngineError('invalid-quality-payload', error.message, error.details);
      }
      /* c8 ignore next */
      throw error;
    }
  }
  return payloadValidation;
}

function compactRunnerPayload(
  nodes: readonly RawSnapshotNode[],
  projection: 'regular' | 'raw',
  request: IosSnapshotRequest,
): ReturnType<typeof buildIosInteractiveSnapshotPresentation> & { compacted: boolean } {
  if (projection === 'regular' && request.interactiveOnly) {
    return { ...buildIosInteractiveSnapshotPresentation([...nodes]), compacted: true };
  }
  // The identity copy holds exactly the payload `validateRunnerPayloads` already checked.
  return {
    nodes: [...nodes],
    presentedIndexesBySourceIndex: identityMapping(nodes),
    compacted: false,
  };
}

function validateRunnerOutput(
  nodes: readonly RawSnapshotNode[],
  projection: 'regular' | 'raw',
  viewport: Rect | undefined,
  foldPolicy: IosSnapshotFoldPolicy,
  hittabilityAvailable: boolean,
  payloadValidation: { parentClipLookups: number },
): { parentClipLookups: number } {
  if (projection !== 'regular' || !viewport) return payloadValidation;
  // The compacted tree is what this command publishes, so a refusal raised here counts in it.
  return validateIosPayload(
    nodes,
    'presented',
    projection,
    viewport,
    foldPolicy,
    hittabilityAvailable,
  );
}

function presentationKeysEqual(
  left: ReturnType<typeof buildIosSnapshotPresentationKey>,
  right: ReturnType<typeof buildIosSnapshotPresentationKey>,
): boolean {
  return (
    left.projection === right.projection &&
    left.interactiveOnly === right.interactiveOnly &&
    left.depth === right.depth &&
    left.scope === right.scope &&
    left.customActions === right.customActions
  );
}

function identityMapping(
  nodes: readonly RawSnapshotNode[],
): ReadonlyMap<number, readonly number[]> {
  return new Map(nodes.map((node) => [node.index, [node.index]]));
}
