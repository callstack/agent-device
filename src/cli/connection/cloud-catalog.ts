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

const MAX_CATALOG_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_CATALOG_JSON_DEPTH = 32;
const MAX_CATALOG_OUTPUT_LENGTH = 4 * 1024 * 1024;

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
  await writeCommandOutput({ json }, view.data, () => {
    const rendered = renderCloudCatalogView(view.nodes);
    if (containsCloudCredential(rendered, [accessToken, ...(catalogCredentials ?? [])])) {
      throw invalidCatalogView();
    }
    return rendered.trim() ? rendered : 'No cloud catalog offers to display.';
  });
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
    maxBytes: MAX_CATALOG_RESPONSE_BYTES,
  });
  const view = asCloudRecord(body);
  if (
    !view ||
    typeof view.version !== 'number' ||
    !Array.isArray(view.nodes) ||
    !Array.isArray(view.data) ||
    !hasCatalogJsonDepth(body, 0) ||
    containsCloudCredential(body, [accessToken, ...(options.catalogCredentials ?? [])])
  ) {
    throw invalidCatalogView();
  }
  return { version: view.version, nodes: view.nodes, data: view.data };
}

function invalidCatalogView(): AppError {
  return new AppError('COMMAND_FAILED', 'Cloud session API returned an invalid catalog view.');
}

function hasCatalogJsonDepth(value: unknown, depth: number): boolean {
  if (depth > MAX_CATALOG_JSON_DEPTH) return false;
  if (Array.isArray(value)) {
    return value.every((item) => hasCatalogJsonDepth(item, depth + 1));
  }
  const record = asCloudRecord(value);
  return !record || Object.values(record).every((item) => hasCatalogJsonDepth(item, depth + 1));
}

const INDENT = '  ';

type CatalogOutput = {
  lines: string[];
  length: number;
};

function appendLine(output: CatalogOutput, line: string): void {
  output.length += line.length + 1;
  if (output.length > MAX_CATALOG_OUTPUT_LENGTH) {
    throw new AppError('COMMAND_FAILED', 'Cloud catalog display exceeds the output limit.');
  }
  output.lines.push(line);
}

type CatalogRow = { cells: string[]; book?: string };

/** Renders the node kinds `heading`, `group`, `row`, `text` and `note`. Other kinds are skipped. */
export function renderCloudCatalogView(nodes: readonly unknown[]): string {
  const output: CatalogOutput = { lines: [], length: 0 };
  renderNodes(nodes, 0, undefined, output);
  return output.lines.join('\n');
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
  output: CatalogOutput,
): void {
  const pad = INDENT.repeat(depth);
  const rows: CatalogRow[] = [];
  const flushRows = () => {
    for (const line of table(columns, rows)) appendLine(output, pad + line);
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
    renderNode(node, depth, output);
  }
  flushRows();
}

function catalogRow(node: Record<string, unknown>): CatalogRow | undefined {
  if (node.kind !== 'row' || !isTextArray(node.cells)) return undefined;
  const book = textOf(node, 'book');
  return { cells: node.cells.map(printable), ...(book !== undefined && { book }) };
}

function renderNode(node: Record<string, unknown>, depth: number, output: CatalogOutput): void {
  const pad = INDENT.repeat(depth);
  const text = textOf(node, 'text');
  if (node.kind === 'heading' && text !== undefined) {
    if (output.lines.length > 0) appendLine(output, '');
    appendLine(output, pad + text);
  } else if (node.kind === 'text' && text !== undefined) {
    appendLine(output, pad + text);
  } else if (node.kind === 'note' && text !== undefined) {
    appendLine(output, `${pad}Note: ${text}`);
  } else if (node.kind === 'group') {
    renderGroup(node, depth, output);
  }
}

function renderGroup(node: Record<string, unknown>, depth: number, output: CatalogOutput): void {
  const title = textOf(node, 'title');
  if (title === undefined || !Array.isArray(node.children)) return;
  appendLine(output, INDENT.repeat(depth) + title);
  const columns = isTextArray(node.columns) ? node.columns.map(printable) : undefined;
  renderNodes(node.children, depth + 1, columns, output);
}

/** Left-aligned columns. A row's `book` hint is the last column. */
function* table(columns: string[] | undefined, rows: readonly CatalogRow[]) {
  if (rows.length === 0) return;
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
  for (const cells of all) {
    yield cells
      .map((cell, index) => (index === cells.length - 1 ? cell : cell.padEnd(widths[index]!)))
      .join('  ')
      .trimEnd();
  }
}

function isTextArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}
