import { isCloudPlatform, type CloudPlatform } from '@agent-device/contracts/hosted-attachment';
import { AppError } from '@agent-device/kernel/errors';
import {
  asCloudRecord,
  containsCloudCredential,
  fetchCloudApi,
  isCloudText,
  readCloudJsonResponse,
  isControlCharacter,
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
  vendor?: string;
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
    /** A caller's own cancellation and deadline. The request keeps its shorter cap either way. */
    signal?: AbortSignal;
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
    signal: options.signal
      ? AbortSignal.any([AbortSignal.timeout(30_000), options.signal])
      : AbortSignal.timeout(30_000),
  });
  const body = await readCloudJsonResponse(response, {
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

const CATALOG_PLATFORM_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

/** The platforms the catalog offers for one vendor, sorted and without repeats. */
async function catalogVendorPlatforms(
  access: { cloudBaseUrl: string; accessToken: string; credentials?: ReadonlySet<string> },
  vendor: string,
  options: { signal?: AbortSignal } = {},
): Promise<string[]> {
  const view = await fetchCloudCatalogView(access.cloudBaseUrl, access.accessToken, {
    filters: { vendor },
    catalogCredentials: access.credentials,
    signal: options.signal,
  });
  const platforms = view.data.flatMap((row) => {
    const offer = asCloudRecord(row);
    return offer?.vendor === vendor &&
      typeof offer.platform === 'string' &&
      CATALOG_PLATFORM_PATTERN.test(offer.platform)
      ? [offer.platform]
      : [];
  });
  return [...new Set(platforms)].sort();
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

function reserveOutput(output: CatalogOutput, length: number): void {
  output.length += length + 1;
  if (output.length > MAX_CATALOG_OUTPUT_LENGTH) {
    throw new AppError('COMMAND_FAILED', 'Cloud catalog display exceeds the output limit.');
  }
}

function appendLine(output: CatalogOutput, line: string): void {
  reserveOutput(output, line.length);
  output.lines.push(line);
}

type CatalogRow = { cells: string[]; book: string | undefined };

/** Renders the node kinds `heading`, `group`, `row`, `text` and `note`. Other kinds are skipped. */
export function renderCloudCatalogView(nodes: readonly unknown[]): string {
  const output: CatalogOutput = { lines: [], length: 0 };
  renderNodes(nodes, 0, undefined, output);
  return output.lines.join('\n');
}

/** Server text never reaches the terminal as a control sequence. */
function printable(text: string): string {
  return [...text].filter((char) => !isControlCharacter(char.codePointAt(0)!)).join('');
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
    appendTable(output, pad, columns, rows);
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
    const block = catalogBlock(node, depth, output);
    if (!block) continue;
    flushRows();
    block();
  }
  flushRows();
}

function catalogRow(node: Record<string, unknown>): CatalogRow | undefined {
  if (node.kind !== 'row' || !isTextArray(node.cells)) return undefined;
  return { cells: node.cells.map(printable), book: bookHint(node.book) };
}

/** A hint is a command line fragment. Deleting a separator would join two arguments. */
function bookHint(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if ([...value].some((char) => isControlCharacter(char.codePointAt(0)!)))
    throw invalidCatalogView();
  return isCloudText(value) ? value : undefined;
}

/** The node's output as a deferred render, or undefined when the node emits nothing. */
function catalogBlock(
  node: Record<string, unknown>,
  depth: number,
  output: CatalogOutput,
): (() => void) | undefined {
  const pad = INDENT.repeat(depth);
  const text = textOf(node, 'text');
  if (node.kind === 'heading' && text !== undefined) {
    return () => {
      if (output.lines.length > 0) appendLine(output, '');
      appendLine(output, pad + text);
    };
  }
  if (node.kind === 'text' && text !== undefined) return () => appendLine(output, pad + text);
  if (node.kind === 'note' && text !== undefined) {
    return () => appendLine(output, `${pad}Note: ${text}`);
  }
  if (node.kind === 'group') return groupBlock(node, depth, output);
  return undefined;
}

function groupBlock(
  node: Record<string, unknown>,
  depth: number,
  output: CatalogOutput,
): (() => void) | undefined {
  const title = textOf(node, 'title');
  const children = node.children;
  if (title === undefined || !Array.isArray(children)) return undefined;
  return () => {
    appendLine(output, INDENT.repeat(depth) + title);
    const columns = isTextArray(node.columns) ? node.columns.map(printable) : undefined;
    renderNodes(children, depth + 1, columns, output);
  };
}

const COLUMN_GAP = '  ';

/**
 * Left-aligned columns. A row's `book` hint sits after the group's data columns. Each line is
 * charged to the output budget before its padding is built, and trailing empty cells cost nothing.
 */
function appendTable(
  output: CatalogOutput,
  pad: string,
  columns: string[] | undefined,
  rows: readonly CatalogRow[],
): void {
  if (rows.length === 0) return;
  const withBook = rows.some((row) => row.book !== undefined);
  const dataCount = rows.reduce(
    (count, row) => Math.max(count, row.cells.length),
    columns?.length ?? 0,
  );
  const lines: CatalogRow[] = [
    ...(columns ? [{ cells: columns, book: withBook ? 'book' : undefined }] : []),
    ...rows,
  ];
  const cellAt = (line: CatalogRow, index: number) =>
    index < line.cells.length ? line.cells[index]! : index === dataCount ? (line.book ?? '') : '';
  const widths: number[] = Array.from({ length: dataCount + 1 }, () => 0);
  for (const line of lines) {
    line.cells.forEach((cell, index) => {
      widths[index] = Math.max(widths[index]!, cell.length);
    });
    widths[dataCount] = Math.max(widths[dataCount]!, line.book?.length ?? 0);
  }
  const offsets = [0];
  for (const width of widths) offsets.push(offsets.at(-1)! + width + COLUMN_GAP.length);
  for (const line of lines) {
    const last = lastVisibleCell(line, dataCount);
    if (last < 0) {
      appendLine(output, '');
      continue;
    }
    const lastCell = cellAt(line, last).trimEnd();
    reserveOutput(output, pad.length + offsets[last]! + lastCell.length);
    const cells: string[] = [];
    for (let index = 0; index < last; index += 1)
      cells.push(cellAt(line, index).padEnd(widths[index]!));
    cells.push(lastCell);
    output.lines.push(pad + cells.join(COLUMN_GAP));
  }
}

function lastVisibleCell(line: CatalogRow, dataCount: number): number {
  if (line.book?.trim()) return dataCount;
  for (let index = line.cells.length - 1; index >= 0; index -= 1) {
    if (line.cells[index]!.trim()) return index;
  }
  return -1;
}

function isTextArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

/**
 * The one platform a vendor offers that `connect cloud` can book, or a refusal that lists the
 * bookable ones, or says there are none. An OpenHarmony offer does not compete with another one. The catalog read spends the connect budget.
 */
export async function inferVendorPlatform(
  access: Parameters<typeof catalogVendorPlatforms>[0],
  vendor: string,
  budget: {
    signal: AbortSignal;
    stopError(stage: 'catalog', cause?: unknown): AppError | undefined;
  },
): Promise<CloudPlatform> {
  let platforms: string[];
  try {
    platforms = await catalogVendorPlatforms(access, vendor, { signal: budget.signal });
  } catch (error) {
    throw budget.stopError('catalog', error) ?? error;
  }
  const bookable = platforms.filter(isCloudPlatform);
  // OpenHarmony needs its own plugin and hdc, so it is inferred only when nothing else is offered.
  const usual = bookable.filter((platform) => platform !== 'harmonyos');
  const [inferred, ...others] = usual.length > 0 ? usual : bookable;
  if (inferred && others.length === 0) return inferred;
  throw new AppError(
    'INVALID_ARGS',
    'connect cloud requires --platform ios, android or harmonyos.',
    {
      vendor,
      platforms,
      hint:
        bookable.length > 0
          ? `Vendor ${vendor} offers ${bookable.join(', ')}. Pass --platform with one of them.`
          : platforms.length > 0
            ? `Vendor ${vendor} offers no platform connect cloud can book (the catalog lists ${platforms.join(', ')}). Run agent-device connect cloud list to see the catalog.`
            : `The catalog lists no offers from vendor ${vendor}. Run agent-device connect cloud list to see the vendors.`,
    },
  );
}
