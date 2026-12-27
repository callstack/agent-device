// Type surface for the plain-Node Apple runner source packager (it must stay runnable by bare
// `node`). Keep it in step with the exports of `./package-apple-runner-source.mjs`.
export const UNIT_TEST_CONDITION: 'AGENT_DEVICE_RUNNER_UNIT_TESTS';
export function canStripObjectiveCCommentLines(source: string): boolean;
export function shouldSkipRunnerEntry(
  entry: import('node:fs').Dirent,
  relativePath: string,
): boolean;
export function stripRunnerUnitTestBlocks(
  source: string,
  filePath?: string,
): { contents: string; strippedBlocks: number };
