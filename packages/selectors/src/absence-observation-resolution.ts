import type { Platform, PublicPlatform } from '@agent-device/kernel/device';
import type { SnapshotState } from '@agent-device/contracts/snapshot-model';
import { readNodeLocalIdentity } from '@agent-device/ad-script';
import { parseSelectorChain } from './internal/parse.ts';
import { normalizeText } from './internal/find.ts';
import { resolveSelectorPipeline } from './selector-pipeline.ts';
import { SELECTOR_PIPELINE_POLICIES } from './selector-pipeline-policy.ts';
import { classifyAbsenceObservation, type AbsenceObservation } from './absence-observation.ts';
import { absenceObservationError } from './absence-observation-errors.ts';

export type AbsenceObservationResult = {
  predicate: 'absent';
  pass: true;
  selector: string;
  matches: 0;
};

export type ResolvedAbsenceObservation = {
  selector: string;
  observation: AbsenceObservation;
};

/** Keep alternative order. Only a positive compound ID needs the tree's other fields. */
export function planTestIdAbsence(expression: string, ids: readonly string[]) {
  const pending: string[] = [];
  const compoundIds = new Map<string, number>();
  let skippedId = false;
  let fallback: ResolvedAbsenceObservation = {
    selector: expression,
    observation: { kind: 'absent', matches: 0 },
  };
  for (const selector of parseSelectorChain(expression).selectors) {
    const id = selector.terms.find((term) => term.key === 'id')?.value;
    if (typeof id === 'string') {
      const key = normalizeText(id);
      const matches = ids.filter((value) => normalizeText(value) === key);
      if (matches.length === 0) {
        skippedId = true;
        continue;
      }
      if (selector.terms.length === 1) {
        fallback = {
          selector: selector.raw,
          observation: {
            kind: 'present',
            matches: matches.length,
            firstMatch: readNodeLocalIdentity({ identifier: matches[0], type: 'element' }),
          },
        };
        break;
      }
      compoundIds.set(key, matches.length);
    }
    pending.push(selector.raw);
  }
  return {
    selector: pending.join(' || '),
    includeRects: compoundIds.size > 0,
    skippedId,
    fallback,
    coversCompoundIds(snapshot: SnapshotState) {
      for (const [id, count] of compoundIds) {
        const matches = snapshot.nodes.filter(
          (node) => node.identifier !== undefined && normalizeText(node.identifier) === id,
        );
        if (matches.length < count) return false;
      }
      return true;
    },
  };
}

export async function resolveAbsenceObservationState(
  snapshot: SnapshotState,
  selectorExpression: string,
  platform: Platform | PublicPlatform,
): Promise<ResolvedAbsenceObservation> {
  const matched = await resolveSelectorPipeline(
    SELECTOR_PIPELINE_POLICIES.readAny,
    snapshot.nodes,
    selectorExpression,
    { platform },
  );
  const matches =
    matched.kind === 'target' || matched.kind === 'ambiguous'
      ? matched.matchedNodes
      : matched.kind === 'occluded'
        ? [matched.node]
        : [];
  return {
    selector:
      matched.kind === 'target' || matched.kind === 'ambiguous'
        ? matched.selector
        : selectorExpression,
    observation: classifyAbsenceObservation(snapshot, matches),
  };
}

export function resolveAbsenceObservation(
  resolved: ResolvedAbsenceObservation,
  selectorExpression: string,
): AbsenceObservationResult {
  const observation = resolved.observation;
  if (observation.kind !== 'absent') {
    throw absenceObservationError(resolved.selector, observation);
  }
  return {
    predicate: 'absent',
    pass: true,
    selector: selectorExpression,
    matches: observation.matches,
  };
}
