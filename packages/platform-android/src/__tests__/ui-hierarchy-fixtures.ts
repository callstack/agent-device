import {
  buildUiHierarchySnapshot,
  androidUiHierarchyEntries,
  parseUiHierarchyTree,
  type AndroidUiHierarchySnapshotOptions,
} from '../ui-hierarchy.ts';
import { buildAndroidSnapshotClickabilityEvidence } from '../snapshot-clickability.ts';
import { createAndroidSnapshotCapture } from '../snapshot-capture.ts';
import {
  readAndroidTextAtPointInHierarchy,
  verifyAndroidFilledTextInHierarchy,
} from '../fill-verification.ts';

type TailOf<F> = F extends (first: never, ...rest: infer R) => unknown ? R : never;

/** XML in, presented nodes out — the production pair (`snapshotAndroid`) minus the helper capture. */
export function parseUiHierarchy(
  xml: string,
  maxNodes: number | undefined,
  options: AndroidUiHierarchySnapshotOptions,
): ReturnType<typeof createAndroidSnapshotCapture> {
  const built = buildUiHierarchySnapshot(parseUiHierarchyXml(xml), maxNodes, options);
  const { sourceNodes: _sourceNodes, occlusionContext, ...snapshot } = built;
  return createAndroidSnapshotCapture(
    {
      ...snapshot,
      androidSnapshot: { backend: 'android-helper' },
      quality: { state: 'healthy', backend: 'android-helper' },
    },
    {
      clickability: buildAndroidSnapshotClickabilityEvidence(built),
      occlusionContext,
    },
  );
}

export function parseUiHierarchyXml(xml: string): ReturnType<typeof parseUiHierarchyTree> {
  return parseUiHierarchyTree(androidUiHierarchyEntries(xml));
}

export const verifyFilledXml = (
  xml: string,
  ...rest: TailOf<typeof verifyAndroidFilledTextInHierarchy>
) => verifyAndroidFilledTextInHierarchy(androidUiHierarchyEntries(xml), ...rest);

export const readTextInXml = (
  xml: string,
  ...rest: TailOf<typeof readAndroidTextAtPointInHierarchy>
) => readAndroidTextAtPointInHierarchy(androidUiHierarchyEntries(xml), ...rest);
