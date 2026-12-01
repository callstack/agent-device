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
  // oxlint-disable-next-line no-control-regex -- the class removes control characters.
  return text.replaceAll(/[\u0000-\u001f\u007f-\u009f]/g, '');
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
    if (node?.kind === 'row' && isTextArray(node.cells)) {
      rows.push({
        cells: node.cells.map(printable),
        ...(isCloudText(node.book) && { book: printable(node.book) }),
      });
      continue;
    }
    flushRows();
    if (node?.kind === 'heading' && isCloudText(node.text)) {
      if (lines.length > 0) lines.push('');
      lines.push(pad + printable(node.text));
    } else if (node?.kind === 'text' && isCloudText(node.text)) {
      lines.push(pad + printable(node.text));
    } else if (node?.kind === 'note' && isCloudText(node.text)) {
      lines.push(`${pad}Note: ${printable(node.text)}`);
    } else if (node?.kind === 'group' && isCloudText(node.title) && Array.isArray(node.children)) {
      lines.push(pad + printable(node.title));
      const childColumns = isTextArray(node.columns) ? node.columns.map(printable) : undefined;
      renderNodes(node.children, depth + 1, childColumns, lines);
    }
  }
  flushRows();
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
