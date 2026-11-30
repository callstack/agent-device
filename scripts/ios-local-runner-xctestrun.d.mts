// Type surface for the plain-Node local runner packager helpers (they must stay runnable by bare
// `node`). Keep it in step with the exports of `./ios-local-runner-xctestrun.mjs`.
export function requireSafeRelativePath(relativePath: unknown): string;

export function portableXctestrun(xctestrun: Record<string, unknown>): Record<string, unknown>;
