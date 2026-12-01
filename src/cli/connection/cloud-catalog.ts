import { AppError } from '@agent-device/kernel/errors';
import {
  asCloudRecord,
  containsCloudCredential,
  fetchCloudApi,
  isCloudText,
  readCloudJsonResponse,
} from '../cloud-response.ts';
import type { EnvMap } from '@agent-device/kernel/source-value';
import { writeCommandOutput } from '../commands/shared.ts';
import { resolveCloudCatalogAccess } from './cloud-catalog-access.ts';

/** The catalog filters the cloud service applies. Each one is sent as a query parameter. */
export type CloudCatalogFilters = {
  platform?: string;
  form?: string;
  os?: string;
  device?: string;
};

/**
 * The display tree the cloud service sends for `connect cloud list`. The service decides what
 * the nodes say. The CLI renders the known kinds and skips every other kind.
 */
export type CloudCatalogView = {
  version: number;
  nodes: unknown[];
  data: unknown[];
};

export async function runCloudCatalog(options: {
  stateDir: string;
  env: EnvMap;
  live?: boolean;
  filters: CloudCatalogFilters;
  json: boolean;
}): Promise<void> {
  const { stateDir, env, live, filters, json } = options;
  const { accessToken, cloudBaseUrl, catalogCredentials } = await resolveCloudCatalogAccess({
    stateDir,
    env,
  });
  const view = await fetchCloudCatalogView(cloudBaseUrl, accessToken, {
    live,
    filters,
    catalogCredentials,
  });
  await writeCommandOutput({ json }, view.data, () => renderCloudCatalogView(view.nodes));
}

/** The authenticated catalog view for the filters. */
export async function fetchCloudCatalogView(
  baseUrl: string,
  accessToken: string,
  options: {
    live?: boolean;
    filters?: CloudCatalogFilters;
    catalogCredentials?: ReadonlySet<string>;
  } = {},
): Promise<CloudCatalogView> {
  const url = new URL('/v1/catalog/view', baseUrl);
  for (const [name, value] of Object.entries(options.filters ?? {})) {
    if (value !== undefined) url.searchParams.set(name, value);
  }
  if (options.live) url.searchParams.set('availability', 'live');
  const response = await fetchCloudApi(url, {
    method: 'GET',
    headers: { authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(30_000),
  });
  const body = await readCloudJsonResponse<unknown>(response, {
    origin: url.origin,
    rejectedMessage: 'Cloud session API could not list the catalog.',
  });
  const view = asCloudRecord(body);
  if (
    !view ||
    typeof view.version !== 'number' ||
    !Array.isArray(view.nodes) ||
    !Array.isArray(view.data) ||
    containsCloudCredential(body, [accessToken, ...(options.catalogCredentials ?? [])])
  ) {
    throw new AppError('COMMAND_FAILED', 'Cloud session API returned an invalid catalog view.');
  }
  return { version: view.version, nodes: view.nodes, data: view.data };
}

const INDENT = '  ';

type CatalogRow = { cells: string[]; book?: string };

/** Renders the node kinds `heading`, `group`, `row`, `text` and `note`. Other kinds are skipped. */
export function renderCloudCatalogView(nodes: readonly unknown[]): string {
  const lines: string[] = [];
  renderNodes(nodes, 0, undefined, lines);
  return lines.join('\n');
}

/** Server text never reaches the terminal as a control sequence. */
function printable(text: string): string {
  return [...text].filter((char) => !isControl(char.codePointAt(0)!)).join('');
}

function isControl(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f);
}

/** The node's text field, when it is non-empty text. */
function textOf(node: Record<string, unknown>, field: string): string | undefined {
  const value = node[field];
  return isCloudText(value) ? printable(value) : undefined;
}

function renderNodes(
  nodes: readonly unknown[],
  depth: number,
  columns: string[] | undefined,
  lines: string[],
): void {
  const pad = INDENT.repeat(depth);
  const rows: CatalogRow[] = [];
  const flushRows = () => {
    lines.push(...table(columns, rows).map((line) => pad + line));
    rows.length = 0;
  };
  for (const value of nodes) {
    const node = asCloudRecord(value);
    if (!node) continue;
    const row = catalogRow(node);
    if (row) {
      rows.push(row);
      continue;
    }
    flushRows();
    renderNode(node, depth, lines);
  }
  flushRows();
}

function catalogRow(node: Record<string, unknown>): CatalogRow | undefined {
  if (node.kind !== 'row' || !isTextArray(node.cells)) return undefined;
  const book = textOf(node, 'book');
  return { cells: node.cells.map(printable), ...(book !== undefined && { book }) };
}

function renderNode(node: Record<string, unknown>, depth: number, lines: string[]): void {
  const pad = INDENT.repeat(depth);
  const text = textOf(node, 'text');
  if (node.kind === 'heading' && text !== undefined) {
    if (lines.length > 0) lines.push('');
    lines.push(pad + text);
  } else if (node.kind === 'text' && text !== undefined) {
    lines.push(pad + text);
  } else if (node.kind === 'note' && text !== undefined) {
    lines.push(`${pad}Note: ${text}`);
  } else if (node.kind === 'group') {
    renderGroup(node, depth, lines);
  }
}

function renderGroup(node: Record<string, unknown>, depth: number, lines: string[]): void {
  const title = textOf(node, 'title');
  if (title === undefined || !Array.isArray(node.children)) return;
  lines.push(INDENT.repeat(depth) + title);
  const columns = isTextArray(node.columns) ? node.columns.map(printable) : undefined;
  renderNodes(node.children, depth + 1, columns, lines);
}

/** Left-aligned columns. A row's `book` hint is the last column. */
function table(columns: string[] | undefined, rows: readonly CatalogRow[]) {
  if (rows.length === 0) return [];
  const withBook = rows.some((row) => row.book !== undefined);
  const header = columns ? [...columns, ...(withBook ? ['book'] : [])] : undefined;
  const body = rows.map((row) => [...row.cells, ...(withBook ? [row.book ?? ''] : [])]);
  const all = header ? [header, ...body] : body;
  const widths: number[] = [];
  for (const cells of all) {
    cells.forEach((cell, index) => {
      widths[index] = Math.max(widths[index] ?? 0, cell.length);
    });
  }
  return all.map((cells) =>
    cells
      .map((cell, index) => (index === cells.length - 1 ? cell : cell.padEnd(widths[index]!)))
      .join('  ')
      .trimEnd(),
  );
}

function isTextArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}
