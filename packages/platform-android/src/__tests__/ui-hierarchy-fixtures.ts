import { androidUiHierarchyEntries, parseUiHierarchyTree } from '../ui-hierarchy.ts';
import {
  readAndroidTextAtPointInHierarchy,
  verifyAndroidFilledTextInHierarchy,
} from '../fill-verification.ts';

type TailOf<F> = F extends (first: never, ...rest: infer R) => unknown ? R : never;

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
