type ModuleGraph = {
  getModuleInfo(
    id: string,
  ): { importedIds: readonly string[]; dynamicallyImportedIds: readonly string[] } | null;
};

/** The CLI and the modules that every device command imports on its way to the daemon. */
export const CLI_STARTUP_ROOTS = [
  'src/cli.ts',
  'src/cli/cli-daemon-transport.ts',
  'src/cli/commands/connection-lease-admission.ts',
  'src/cli/commands/generic.ts',
  'src/cli/connect-preflight.ts',
  'src/cli/connection/command-connection.ts',
  'src/cli/connection/provider-admission.ts',
  'src/cli/run-platform-binding.ts',
  'packages/daemon-client/src/daemon-client-attach.ts',
  'packages/daemon-client/src/daemon-client-ensure.ts',
  'packages/daemon-client/src/daemon-client-ensuring.ts',
  'packages/daemon-client/src/daemon-client-lifecycle.ts',
  'packages/daemon-client/src/daemon-client-loopback-probe.ts',
  'packages/host-kit/src/code-signature-cache.ts',
  'packages/plugins/src/plugin-sync.ts',
] as const;

/**
 * Names the chunk for a module that every device command loads, so that Node opens a few files
 * instead of one small file per shared module. `consumers` are the other ways into the build.
 * Modules share a chunk only when the same consumers reach them. A consumer therefore never loads
 * code that it cannot use, and the chunks cannot import each other in a cycle. `named` gives the
 * chunk that holds a module a fixed name.
 */
export function createCliStartupChunkNamer(
  roots: readonly string[],
  consumers: readonly string[],
  named: ReadonlyMap<string, string>,
): (id: string, graph: ModuleGraph) => string | null {
  let names: Map<string, string> | undefined;
  return (id, graph) =>
    (names ??= nameStartupChunks(graph, roots, consumers, named)).get(id) ?? null;
}

function nameStartupChunks(
  graph: ModuleGraph,
  roots: readonly string[],
  consumers: readonly string[],
  named: ReadonlyMap<string, string>,
): Map<string, string> {
  const reached = consumers.map((entry) => ({
    eager: reachableModules(graph, [entry], false),
    all: reachableModules(graph, [entry], true),
  }));
  const chunks = new Map<string, string[]>();
  for (const id of reachableModules(graph, roots, false)) {
    const key = reached.map(({ eager, all }) => (eager.has(id) ? 2 : all.has(id) ? 1 : 0)).join('');
    const members = chunks.get(key);
    if (members) members.push(id);
    else chunks.set(key, [id]);
  }
  const names = new Map<string, string>();
  for (const [index, members] of [...chunks.values()].entries()) {
    const fixed = members.find((id) => named.has(id));
    const name = (fixed && named.get(fixed)) ?? `cli-shared-${index.toString(36)}`;
    for (const id of members) names.set(id, name);
  }
  return names;
}

function reachableModules(
  graph: ModuleGraph,
  entries: readonly string[],
  includeLazy: boolean,
): Set<string> {
  const reached = new Set<string>();
  const queue = [...entries];
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    if (reached.has(id)) continue;
    const info = graph.getModuleInfo(id);
    if (!info) {
      if (entries.includes(id)) throw new Error(`CLI startup chunks name a missing module: ${id}`);
      continue;
    }
    reached.add(id);
    queue.push(...info.importedIds);
    if (includeLazy) queue.push(...info.dynamicallyImportedIds);
  }
  return reached;
}
