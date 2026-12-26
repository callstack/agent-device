import path from 'node:path';
import { DAEMON_SOURCE_ROOT } from './tracked-sources.ts';
import { PLATFORMS } from '@agent-device/kernel/device';
import { createGraph, genDFS, getStronglyConnectedComponents, getSubgraph } from '@statelyai/graph';
import { parseSync } from 'oxc-parser';
import {
  asNode,
  destructuredDynamicImportBindings,
  memberName,
  nodeList,
  propertyName,
  visitAst,
  type AstNode,
} from './layering-ast.ts';
import { declaredRootModuleZone } from './root-module-zones.ts';
import {
  importGraphFromResolvedEdges,
  STATIC_EDGES,
  VALUE_EDGES,
} from '../depgraph/import-graph.ts';

export type ImportEdge = {
  spec: string;
  dynamic: boolean;
  typeOnly: boolean;
  line: number;
  /**
   * Named symbols imported from the target; empty for side-effect and namespace imports, and for
   * dynamic imports that do not destructure named bindings.
   */
  symbols: readonly string[];
  /** A module namespace binding, an unqualified import type, or a wildcard re-export. */
  wholeModule?: true;
  /**
   * The import takes more than `symbols` lists: a default specifier, or a rest element or computed
   * key in a destructured dynamic import.
   */
  partialSymbols?: true;
  /**
   * The `symbols` written with a per-specifier `type` marker (`import { type A, b } from …`). Those
   * names are erased at runtime, so a rule that polices what an import loads judges the rest. An edge
   * whose every name is like this is reported as `typeOnly`, and `symbols` still lists them: that list
   * is what the name is called, not what is loaded. A caller that builds an edge by hand leaves it
   * empty.
   */
  typeSymbols?: readonly string[];
};

export type ResolvedImportEdge = ImportEdge & {
  file: string;
  target: string;
  fromZone: string;
  toZone: string;
};

export type LayeringViolation = {
  rule: string;
  file: string;
  line: number;
  message: string;
};

export type BackEdgeMap = Record<string, string[]>;

// The ranked target spine. Back-edge detection is defined ONLY between two ranked
// zones: an edge whose source outranks its target (lower number imports higher) is a
// spine back-edge. Zones NOT in this map are intentionally unranked (see
// `UNRANKED_ZONES`); the gate does not rank them, so ranking their edges would claim a
// back-edge guarantee the code does not make. Every production zone must be either
// ranked here or listed as unranked — `unclassifiedZones` and `model.test.ts` guard
// that no zone is silently unclassified.
const TARGET_DAG_RANK = new Map([
  ['build-config', 1],
  ['ad-replay', 1],
  ['ad-script', 1],
  ['command-registry', 1],
  ['contracts', 1],
  ['device-selection', 1],
  ['gestures', 1],
  ['maestro', 1],
  ['replay-port', 1],
  ['replay', 1],
  ['replay-test', 1],
  ['selectors', 1],
  ['session-journal', 1],
  ['command-surface', 2],
  ['core', 2],
  ['daemon-contracts', 2],
  ['command-output', 3],
  ['command-runtime', 3],
  ['commands', 3],
  ['mcp', 3],
  ['daemon-server', 4],
  ['platform-runtime', 4],
  ['remote', 4],
  ['plugins', 4],
  ['daemon-client', 5],
  // The client factory builds the typed client over the daemon-client transport.
  ['client', 5],
  // The SDK entries publish the typed client, which reaches the daemon through daemon-client.
  ['ai-sdk', 6],
  ['sdk', 6],
  ['cli', 7],
  // Reached only through `loadHost`'s import(), so every spine zone ranks below it.
  ['platform-runtime-host', 8],
  ['(root)', 9],
]);

export const RANKED_ZONES: ReadonlySet<string> = new Set(TARGET_DAG_RANK.keys());

/**
 * Spine rank of a zone, or `null` when the zone is intentionally unranked. The gate compares
 * ranks internally; this is exported for the dependency-graph report, which records the rank per
 * zone so a consumer can tell an inversion from an ordinary edge without re-deriving the spine.
 */
export function zoneRank(zone: string): number | null {
  return TARGET_DAG_RANK.get(zone) ?? null;
}

// Zones deliberately left OUT of the src folder spine. They are NOT unenforced:
// every file remains under the global value-cycle rule (R4) and the zone-level value DAG
// (R80). Extracted package zones are held by R11 package exports and the no-root-back-import
// rule instead of a src folder rank.
//
// Every other src/ zone is ranked, `(root)` included: root modules declare their zone in
// `root-module-zones.ts`, and `(root)` ranks above the spine. Extracted workspace packages are
// not src/ zones: R11 owns their physical seams, and their zone names only appear in
// workspace-aware graphs. The platform packages additionally carry R13's
// exact-family/composition/laziness policy.
export const UNRANKED_ZONES: ReadonlySet<string> = new Set([
  'kernel',
  'host-kit',
  // macOS host Swift helpers, composed by capture-kit's recording post-processing.
  'host-swift',
  'capture-kit',
  'provision-kit',
  // The Apple-family runner engine: composed by platform-apple, below it in the package graph.
  'apple-runner',
  ...PLATFORMS.map((family) => `platform-${family}`),
  // The managed macOS leaf of the Apple family: a platform package that holds no family.
  'platform-macos',
  'provider-webdriver',
  'provider-aws-device-farm',
  'provider-browserstack',
  'provider-adc',
  'provider-agent-sim',
  'provider-limrun',
  'provider-revyl',
  'provider-testmu',
  'provider-webos',
  'provider-tizen',
  // The DeviceRouter package: it only collects the vendor plugin packages above.
  'router',
  'tv-cdp',
  'proxy',
  'react-native',
  'xml',
]);

export type ZoneClassification = 'ranked' | 'unranked' | 'unclassified';

export function classifyZone(zone: string): ZoneClassification {
  if (RANKED_ZONES.has(zone)) return 'ranked';
  if (UNRANKED_ZONES.has(zone)) return 'unranked';
  return 'unclassified';
}

function sourceLine(source: string, offset: number | null | undefined): number {
  const start = typeof offset === 'number' && offset >= 0 ? offset : 0;
  return source.slice(0, start).split('\n').length;
}

function literalSpecifier(node: unknown): string | undefined {
  if (node === null || typeof node !== 'object') return undefined;
  const record = node as Record<string, unknown>;
  if (record.type === 'Literal' && typeof record.value === 'string') return record.value;
  if (record.type === 'TemplateLiteral') {
    const expressions = record.expressions;
    const quasis = record.quasis;
    if (!Array.isArray(expressions) || expressions.length > 0 || !Array.isArray(quasis)) {
      return undefined;
    }
    const quasi = quasis[0];
    if (quasi === null || typeof quasi !== 'object') return undefined;
    const value = (quasi as Record<string, unknown>).value;
    if (value === null || typeof value !== 'object') return undefined;
    const cooked = (value as Record<string, unknown>).cooked;
    return typeof cooked === 'string' ? cooked : undefined;
  }
  if (
    record.type === 'ParenthesizedExpression' ||
    record.type === 'TSAsExpression' ||
    record.type === 'TSTypeAssertion' ||
    record.type === 'TSSatisfiesExpression' ||
    record.type === 'TSNonNullExpression'
  ) {
    return literalSpecifier(record.expression);
  }
  if (record.type === 'BinaryExpression' && record.operator === '+') {
    const left = literalSpecifier(record.left);
    const right = literalSpecifier(record.right);
    return left === undefined || right === undefined ? undefined : left + right;
  }
  return undefined;
}

type LocatedImportEdge = { edge: ImportEdge; start: number };

/** The named symbols of an import or re-export, and the subset marked `type` per specifier. */
function namedSymbols(
  specifiers: readonly Record<string, unknown>[],
  importedField: 'imported' | 'local',
): Readonly<{ symbols: string[]; typeSymbols: string[] }> {
  const kindField = importedField === 'imported' ? 'importKind' : 'exportKind';
  const names = specifiers.flatMap((specifier) => {
    const name = propertyName(specifier[importedField]);
    const isNamed =
      specifier.type === (importedField === 'imported' ? 'ImportSpecifier' : 'ExportSpecifier');
    return isNamed && name !== undefined
      ? [{ name, typeOnly: specifier[kindField] === 'type' }]
      : [];
  });
  const symbols = [...new Set(names.map(({ name }) => name))];
  const valueSymbols = new Set(names.filter(({ typeOnly }) => !typeOnly).map(({ name }) => name));
  return {
    symbols,
    typeSymbols: symbols.filter((name) => !valueSymbols.has(name)),
  };
}

function importTypeSourceName(qualifier: unknown): string | undefined {
  if (qualifier === null || typeof qualifier !== 'object') return undefined;
  const record = qualifier as Record<string, unknown>;
  if (record.type === 'Identifier') return propertyName(qualifier);
  return record.type === 'TSQualifiedName' ? importTypeSourceName(record.left) : undefined;
}

function specifierTypeOnly(
  declaration: Record<string, unknown>,
  specifiers: readonly Record<string, unknown>[],
  kindField: 'importKind' | 'exportKind',
): boolean {
  if (declaration[kindField] === 'type') return true;
  return specifiers.length > 0 && specifiers.every((specifier) => specifier[kindField] === 'type');
}

function staticImportEdge(
  source: string,
  node: Record<string, unknown>,
  specifierNode: unknown,
  typeOnly: boolean,
  names: Readonly<{ symbols: string[]; typeSymbols: string[] }>,
  wholeModule = false,
): ImportEdge | null {
  const spec = literalSpecifier(specifierNode);
  if (spec === undefined) return null;
  const start = node.start as number | undefined;
  return {
    spec,
    dynamic: false,
    typeOnly,
    line: sourceLine(source, start),
    symbols: names.symbols,
    typeSymbols: names.typeSymbols,
    ...(wholeModule ? { wholeModule: true } : {}),
  };
}

export function parseImports(source: string): ImportEdge[] {
  const parsed = parseSync('layering-imports.ts', source);
  if (parsed.errors.length > 0) {
    throw new SyntaxError(
      `Cannot parse imports: ${parsed.errors.map(({ message }) => message).join('; ')}`,
    );
  }
  const destructured = destructuredDynamicImportBindings(parsed.program);
  const located: LocatedImportEdge[] = [];

  visitAst(parsed.program, (node) => {
    const start = typeof node.start === 'number' ? node.start : 0;
    if (node.type === 'ImportExpression') {
      const spec = literalSpecifier(node.source);
      if (spec === undefined) return;
      const capture = destructured.get(start);
      located.push({
        start,
        edge: {
          spec,
          dynamic: true,
          typeOnly: false,
          line: sourceLine(source, start),
          symbols: capture ? [...capture.symbols] : [],
          typeSymbols: [],
          ...(capture?.partial ? { partialSymbols: true as const } : {}),
        },
      });
      return;
    }

    let edge: ImportEdge | null = null;
    if (node.type === 'ImportDeclaration') {
      const specifiers = Array.isArray(node.specifiers)
        ? (node.specifiers as Record<string, unknown>[])
        : [];
      edge = staticImportEdge(
        source,
        node,
        node.source,
        specifierTypeOnly(node, specifiers, 'importKind'),
        namedSymbols(specifiers, 'imported'),
        specifiers.some((specifier) => specifier.type === 'ImportNamespaceSpecifier'),
      );
      if (edge && specifiers.some((specifier) => specifier.type === 'ImportDefaultSpecifier')) {
        edge.partialSymbols = true;
      }
    } else if (node.type === 'ExportNamedDeclaration' && node.source) {
      const specifiers = Array.isArray(node.specifiers)
        ? (node.specifiers as Record<string, unknown>[])
        : [];
      edge = staticImportEdge(
        source,
        node,
        node.source,
        specifierTypeOnly(node, specifiers, 'exportKind'),
        namedSymbols(specifiers, 'local'),
      );
    } else if (node.type === 'ExportAllDeclaration') {
      edge = staticImportEdge(
        source,
        node,
        node.source,
        node.exportKind === 'type',
        { symbols: [], typeSymbols: [] },
        true,
      );
    } else if (node.type === 'TSImportType') {
      const sourceName = importTypeSourceName(node.qualifier);
      const symbols = sourceName === undefined ? [] : [sourceName];
      edge = staticImportEdge(
        source,
        node,
        node.source,
        true,
        { symbols, typeSymbols: symbols },
        node.qualifier == null,
      );
    }
    if (edge) located.push({ edge, start });
  });

  return located
    .sort(
      (left, right) =>
        left.edge.line - right.edge.line ||
        Number(right.edge.dynamic) - Number(left.edge.dynamic) ||
        left.start - right.start,
    )
    .map(({ edge }) => edge);
}

const MODULE_MOCK_RECEIVERS = new Set(['vi', 'vitest']);
// Vitest's module-path-taking APIs: every member of `vi` whose first argument names a module.
const MODULE_MOCK_METHODS = new Set([
  'mock',
  'doMock',
  'unmock',
  'doUnmock',
  'importActual',
  'importMock',
]);
const EXPRESSION_WRAPPERS = new Set([
  'ChainExpression',
  'ParenthesizedExpression',
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSNonNullExpression',
  'TSTypeAssertion',
]);

/** Local names a file binds to Vitest's `vi`/`vitest` (`apis`) or to the whole module (`namespaces`). */
type VitestBindings = { apis: ReadonlySet<string>; namespaces: ReadonlySet<string> };

function unwrapExpression(node: unknown): AstNode | undefined {
  let current = asNode(node);
  while (current !== undefined && EXPRESSION_WRAPPERS.has(current.type as string)) {
    current = asNode(current.expression);
  }
  return current;
}

function memberKey(member: AstNode): string | undefined {
  return member.computed === true ? literalSpecifier(member.property) : memberName(member);
}

/**
 * Value bindings from top-level `import ... from 'vitest'` declarations: `{ vi as x }` and
 * `{ vitest as x }` name the mock API, `* as ns` names a namespace whose `vi`/`vitest` members are
 * the mock API. Type-only declarations and specifiers bind no value, and every other export or
 * module binds nothing here.
 */
function vitestImportBindings(program: unknown): VitestBindings {
  const apis = new Set<string>();
  const namespaces = new Set<string>();
  for (const statement of nodeList(asNode(program)?.body)) {
    const declaration = asNode(statement);
    if (
      declaration?.type !== 'ImportDeclaration' ||
      declaration.importKind === 'type' ||
      literalSpecifier(declaration.source) !== 'vitest'
    ) {
      continue;
    }
    for (const entry of nodeList(declaration.specifiers)) {
      const specifier = asNode(entry);
      const local = asNode(specifier?.local)?.name;
      if (specifier === undefined || specifier.importKind === 'type' || typeof local !== 'string') {
        continue;
      }
      if (specifier.type === 'ImportNamespaceSpecifier') namespaces.add(local);
      else if (MODULE_MOCK_RECEIVERS.has(propertyName(specifier.imported) ?? '')) apis.add(local);
    }
  }
  return { apis, namespaces };
}

/**
 * The global names `vi` and `vitest` always count, and so does every name `vitestImportBindings`
 * found, wherever it appears in the file: a local that shadows an imported alias is still read as
 * the mock API. That over-reports a rare shadowed name and never misses a mock call.
 */
function isMockApiReceiver(node: unknown, bindings: VitestBindings): boolean {
  const receiver = unwrapExpression(node);
  if (receiver?.type === 'Identifier') {
    const name = receiver.name as string;
    return MODULE_MOCK_RECEIVERS.has(name) || bindings.apis.has(name);
  }
  if (receiver?.type !== 'MemberExpression') return false;
  const owner = unwrapExpression(receiver.object);
  const key = memberKey(receiver);
  return (
    owner?.type === 'Identifier' &&
    bindings.namespaces.has(owner.name as string) &&
    key !== undefined &&
    MODULE_MOCK_RECEIVERS.has(key)
  );
}

function mockCallMethod(callee: unknown, bindings: VitestBindings): string | undefined {
  const member = unwrapExpression(callee);
  if (member?.type !== 'MemberExpression') return undefined;
  if (!isMockApiReceiver(member.object, bindings)) return undefined;
  const method = memberKey(member);
  return method !== undefined && MODULE_MOCK_METHODS.has(method) ? method : undefined;
}

/**
 * Module specifiers named by Vitest mock-family calls (`vi.mock('x')`, `vi.doMock`, `vi.unmock`,
 * `vi.importActual`, `vi.importMock`, ...), with their 1-based lines. The loader resolves and
 * instantiates the named module under test just as an `import` would, yet `parseImports` never
 * sees a call expression. Only a literal first argument counts — a quoted string or a template
 * without substitutions; `vi.mock(import('x'))` is already a dynamic `ImportExpression` edge.
 *
 * The receiver is the global `vi`/`vitest`, a name a top-level `import { vi as x } from 'vitest'`
 * binds to either, or a member `vi`/`vitest` of a `import * as ns from 'vitest'` namespace. Only
 * those import declarations are resolved, and a recognized name counts everywhere in the file. A
 * value copied through a variable or a destructuring, reached through `globalThis`, `require` or
 * a dynamic import, or called through `.call`/`.apply` or a comma expression is not followed.
 */
export function parseModuleMockSpecifiers(source: string): { spec: string; line: number }[] {
  const parsed = parseSync('layering-mocks.ts', source);
  if (parsed.errors.length > 0) {
    throw new SyntaxError(
      `Cannot parse mocks: ${parsed.errors.map(({ message }) => message).join('; ')}`,
    );
  }
  const bindings = vitestImportBindings(parsed.program);
  const sites: { spec: string; line: number }[] = [];
  visitAst(parsed.program, (node) => {
    if (node.type !== 'CallExpression') return;
    if (mockCallMethod(node.callee, bindings) === undefined) return;
    const args = node.arguments;
    const spec = Array.isArray(args) ? literalSpecifier(args[0]) : undefined;
    if (spec !== undefined) {
      sites.push({ spec, line: sourceLine(source, node.start as number | undefined) });
    }
  });
  return sites;
}

export function topFolder(file: string): string {
  const packageMatch = /^packages\/([^/]+)\//.exec(file);
  if (packageMatch) return packageMatch[1]!;
  const match = /^src\/([^/]+)\//.exec(file);
  return match ? match[1]! : '(root)';
}

export function targetDagZone(file: string): string {
  // The daemon client is its own package, so the client zone falls out of the package folder;
  // `packages/daemon/src/` is server-only.
  if (file.startsWith(DAEMON_SOURCE_ROOT)) return 'daemon-server';
  return declaredRootModuleZone(file) ?? topFolder(file);
}

// The set of zones every production file resolves into. A zone that is neither ranked
// nor listed as intentionally unranked is an unclassified drift signal.
export function collectZones(files: readonly string[]): Set<string> {
  return new Set(files.map(targetDagZone));
}

// Zones present in `files` that are neither ranked nor intentionally unranked. A new
// `src/<folder>/` must be classified deliberately; leaving it unclassified would let
// its back-edges silently escape the ranked spine. Empty means the partition holds.
export function unclassifiedZones(files: readonly string[]): string[] {
  return [...collectZones(files)].filter((zone) => classifyZone(zone) === 'unclassified').sort();
}

// A relative specifier resolves only within a source root: root `src/`, or a workspace
// package's own `src/` (#1490 W0 added `packages/*/src/**` to the source set, but a bare
// `src/`-prefix check left every intra-package relative import — e.g. a facade re-exporting
// a sibling file — unresolved and invisible to the value-cycle and reverse-reachability graphs).
const PACKAGE_SRC_PREFIX = /^packages\/[^/]+\/src\//;

/**
 * Resolve a workspace specifier against an exports-derived targets map, mirroring
 * Node's exports semantics: exact keys first, then `*` pattern entries with the
 * longest matching prefix winning and the matched suffix filling the target's
 * `*`. The map keeps a pattern entry as its literal key
 * (`@agent-device/daemon/testing/handlers/__tests__/*`), so a plain `get` misses
 * every concrete import of it — which is how the layering edges, the depgraph,
 * mutation ownership, and R11's named-surface check each started resolving
 * pattern-exported specifiers to nothing (#3546 review). This is the single
 * semantics every in-repo consumer applies: `resolveTargetFile`, `namedByExports`,
 * and — by ordering its Vite first-match list to this rule — `workspaceSourceAliases`.
 */
export function resolveWorkspaceSpecifier(
  specifier: string,
  targets: ReadonlyMap<string, string>,
): string | undefined {
  const exact = targets.get(specifier);
  if (exact !== undefined) return exact;
  let best: { prefix: string; target: string } | undefined;
  for (const [key, target] of targets) {
    if (!key.endsWith('*') || !target.includes('*')) continue;
    const prefix = key.slice(0, -1);
    if (!specifier.startsWith(prefix)) continue;
    if (best && best.prefix.length >= prefix.length) continue;
    best = { prefix, target };
  }
  if (!best) return undefined;
  const star = best.target.indexOf('*');
  return (
    best.target.slice(0, star) + specifier.slice(best.prefix.length) + best.target.slice(star + 1)
  );
}

function resolveTargetFile(
  fromFile: string,
  spec: string,
  sourceFiles: ReadonlySet<string>,
  workspaceExportTargets?: ReadonlyMap<string, string>,
): string | null {
  if (spec.startsWith('@agent-device/')) {
    // Workspace specifier (#1490 W0). Real runs pass the exports-derived map
    // (workspaceSpecifierTargets), which is authoritative — it handles '.'
    // facade exports, `*` pattern entries, and any source layout. The
    // positional fallback exists only for map-less fixtures (the P0-pinned
    // depgraph contract) and cannot resolve a bare facade specifier by
    // construction.
    if (workspaceExportTargets) {
      const target = resolveWorkspaceSpecifier(spec, workspaceExportTargets);
      return target !== undefined && sourceFiles.has(target) ? target : null;
    }
    const [name, ...subParts] = spec.slice('@agent-device/'.length).split('/');
    const sub = subParts.join('/');
    if (!name || !sub) return null;
    return (
      [`packages/${name}/src/${sub}.ts`, `src/${name}/${sub}.ts`].find((candidate) =>
        sourceFiles.has(candidate),
      ) ?? null
    );
  }
  if (!spec.startsWith('.')) return null;
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec));
  if (!resolved.startsWith('src/') && !PACKAGE_SRC_PREFIX.test(resolved)) return null;
  const candidates = [
    resolved,
    resolved.replace(/\.js$/, '.ts'),
    `${resolved}.ts`,
    path.posix.join(resolved, 'index.ts'),
  ];
  return candidates.find((candidate) => sourceFiles.has(candidate)) ?? null;
}

export type ImportParser = (source: string) => ImportEdge[];

/**
 * `parseImports` memoized by source text. A ratchet parses two trees that share almost every
 * file, so the second tree costs a parse only where its text differs from the first.
 */
export function memoizedImportParser(): ImportParser {
  const edgesBySource = new Map<string, ImportEdge[]>();
  return (source) => {
    let edges = edgesBySource.get(source);
    if (!edges) {
      edges = parseImports(source);
      edgesBySource.set(source, edges);
    }
    return edges;
  };
}

export function resolveImportEdges(
  sources: ReadonlyMap<string, string>,
  workspaceExportTargets?: ReadonlyMap<string, string>,
  parse: ImportParser = parseImports,
): ResolvedImportEdge[] {
  const sourceFiles = new Set(sources.keys());
  const edges: ResolvedImportEdge[] = [];
  for (const [file, source] of sources) {
    for (const edge of parse(source)) {
      const target = resolveTargetFile(file, edge.spec, sourceFiles, workspaceExportTargets);
      if (!target) continue;
      edges.push({
        ...edge,
        file,
        target,
        fromZone: targetDagZone(file),
        toZone: targetDagZone(target),
      });
    }
  }
  return edges;
}

export function findValueImportCycles(edges: readonly ResolvedImportEdge[]): string[][] {
  const graph = importGraphFromResolvedEdges(edges, VALUE_EDGES);
  const selfCycleFiles = new Set(
    graph.edges.filter((edge) => edge.sourceId === edge.targetId).map((edge) => edge.sourceId),
  );
  const components = getStronglyConnectedComponents(graph).filter(
    (component) => component.length > 1 || selfCycleFiles.has(component[0]!.id),
  );
  const cycles = components.map((component) => {
    const memberIds = component.map(({ id }) => id);
    const componentGraph = getSubgraph(graph, memberIds);
    const firstEdgeByFile = new Map<string, (typeof graph.edges)[number]>();
    for (const edge of componentGraph.edges) {
      if (!firstEdgeByFile.has(edge.sourceId)) firstEdgeByFile.set(edge.sourceId, edge);
    }
    // Inside an SCC every file has an outgoing edge. DFS finds its first back edge before
    // backtracking, so following only the first outgoing edge preserves the reported cycle.
    const firstEdgeGraph = createGraph({
      nodes: componentGraph.nodes,
      edges: [...firstEdgeByFile.values()],
    });
    const path = [...genDFS(firstEdgeGraph, [...memberIds].sort()[0]!)].map(({ id }) => id);
    const target = firstEdgeByFile.get(path.at(-1)!)!.targetId;
    return [...path.slice(path.indexOf(target)), target];
  });

  return cycles.sort((left, right) => left[0]!.localeCompare(right[0]!));
}

function spineInversionPair(edge: ResolvedImportEdge): string | null {
  if (edge.fromZone === edge.toZone) return null;
  const fromRank = TARGET_DAG_RANK.get(edge.fromZone);
  const toRank = TARGET_DAG_RANK.get(edge.toZone);
  if (fromRank === undefined || toRank === undefined || fromRank >= toRank) return null;
  return `${edge.fromZone} -> ${edge.toZone}`;
}

export function backEdgePair(edge: ResolvedImportEdge): string | null {
  if (edge.dynamic || edge.typeOnly) return null;
  return spineInversionPair(edge);
}

// The same ranking applied to TYPE-ONLY edges (R6). R5 deliberately ignores them —
// a type-only import costs nothing at runtime and does not affect cold start — but a
// type-only edge still says "this zone is declared in terms of that one", and that IS a
// boundary claim. Ranking them found 61 inversions the gate had never seen, which is why
// they are ratcheted rather than merely reported against the merge-base with origin/main: see
// `typeInversionCounts` and scripts/layering/type-inversion-ratchet.ts.
export function typeInversionPair(edge: ResolvedImportEdge): string | null {
  if (edge.dynamic || !edge.typeOnly) return null;
  return spineInversionPair(edge);
}

/**
 * R6's measurement: distinct type-only spine inversions per zone pair, keyed `from -> to` and
 * sorted by pair. The ratchet compares this record across two trees, so it is a pure function of
 * the edge set rather than a count taken inside the rule.
 */
export function typeInversionCounts(
  edges: readonly ResolvedImportEdge[],
): Readonly<Record<string, number>> {
  const seen = new Set<string>();
  const counts = new Map<string, number>();
  for (const edge of edges) {
    const pair = typeInversionPair(edge);
    if (!pair) continue;
    const identity = `${edge.file} -> ${edge.target}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    counts.set(pair, (counts.get(pair) ?? 0) + 1);
  }
  return Object.fromEntries([...counts].sort(([left], [right]) => left.localeCompare(right)));
}

export function collectBackEdges(edges: readonly ResolvedImportEdge[]): BackEdgeMap {
  const identitiesByPair = new Map<string, Set<string>>();
  for (const edge of edges) {
    const pair = backEdgePair(edge);
    if (!pair) continue;
    const identities = identitiesByPair.get(pair) ?? new Set<string>();
    identities.add(`${edge.file} -> ${edge.target}`);
    identitiesByPair.set(pair, identities);
  }
  return Object.fromEntries(
    [...identitiesByPair]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([pair, identities]) => [pair, [...identities].sort()]),
  );
}

/**
 * Size of the largest strongly-connected component over value AND type-only edges.
 *
 * R4 keeps the VALUE graph acyclic, so any cycle here is created by type-only imports. That costs
 * nothing at runtime — types are erased — but it bounds what can be read in isolation: every file
 * in the component transitively references every other one's declarations, so none of them has a
 * self-contained slice. Dynamic edges are excluded deliberately: a dynamic import is a lazy seam,
 * and a loop through one is not a comprehension barrier in the same way.
 *
 * Floor semantics, which are specified rather than incidental: only files that participate in at
 * least one non-dynamic edge are considered, so an acyclic graph reports 1 (every such file is its
 * own trivial component) and a graph whose only edges are dynamic reports 0 (no file enters the
 * walk). Both are immaterial to a growth ratchet, but they are pinned in model.test.ts so nobody
 * later reads 0 and 1 as a meaningful difference.
 */
export function largestTypeCycleSize(edges: readonly ResolvedImportEdge[]): number {
  return largestTypeCycleMembers(edges).length;
}

/** Members of the largest value+type strongly-connected component, sorted. */
export function largestTypeCycleMembers(edges: readonly ResolvedImportEdge[]): string[] {
  return getStronglyConnectedComponents(importGraphFromResolvedEdges(edges, STATIC_EDGES))
    .reduce<string[]>((largest, component) => {
      if (component.length > largest.length) largest = component.map(({ id }) => id);
      return largest;
    }, [])
    .sort();
}
