import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The module of a bundled background entrypoint, such as `companion-tunnel`. In source it sits
 * beside the caller; in the published bundle it sits in `internal/` beside the caller's chunk.
 */
export function resolveDetachedEntryModulePath(
  callerModuleUrl: string,
  entrypoint: string,
): string | undefined {
  const callerPath = fileURLToPath(callerModuleUrl);
  const extension = path.extname(callerPath) || '.js';
  const directory = path.dirname(callerPath);
  return [
    path.join(directory, `${entrypoint}${extension}`),
    path.join(directory, 'internal', `${entrypoint}${extension}`),
  ].find((candidate) => fs.existsSync(candidate));
}

/** Node arguments that run an entry module, stripping types when it runs from source. */
export function detachedEntryArgs(modulePath: string, args: readonly string[]): string[] {
  return [
    ...(modulePath.endsWith('.ts') ? ['--experimental-strip-types'] : []),
    modulePath,
    ...args,
  ];
}
