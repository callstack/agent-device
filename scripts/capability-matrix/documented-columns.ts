// DeviceRouter providers whose command admission is not collected. Cells cite
// documentation, plugin code or dated live runs. Other cells stay unverified.

import type { RowId } from './annotations.ts';

export type DocumentedCells = Readonly<Partial<Record<RowId, string>>>;

export type DocumentedColumn = Readonly<{
  id: string;
  label: string;
  /** Cell text by row id. */
  cells: DocumentedCells;
}>;

const perDocs = (text: string): string => `${text} (per plugin docs)`;
const HOST_INPUT_DENIED = '`REMOTE_HOST_INPUT_DENIED`';

/** What every hosted provider answers the same way. */
const HOSTED_CELLS = {
  'snapshot-tree': perDocs('`snapshot -i` works'),
  fold: perDocs('No'),
} satisfies DocumentedCells;

function documented(id: string, label: string, cells: DocumentedCells): DocumentedColumn {
  return { id: `documented-${id}`, label, cells: { ...HOSTED_CELLS, ...cells } };
}

export const DOCUMENTED_COLUMNS: readonly DocumentedColumn[] = [
  documented('adc', 'ADC', {
    install: 'Supported by the plugin for APKs; unverified live',
    uninstall: 'Supported by the plugin; unverified live',
    'install-source': 'Supported by the plugin for APKs; unverified live',
    apps: 'Supported by the plugin; unverified live',
    'app-state': 'Supported by the plugin (package and activity); unverified live',
    push: 'Supported by the plugin via Android broadcasts; unverified live',
    settings: perDocs(
      'Location on and off, appearance, locale, and permission for the session app; location coordinates are unavailable',
    ),
    clipboard: perDocs('Refused on Android 16'),
    record: perDocs('No'),
    logs: perDocs('Yes, over the lease connection; stop before disconnect'),
    perf: perDocs(
      'Yes. Frame reads reset the app’s frame counters; an HPROF snapshot needs an app that permits heap dumps; native captures need the device’s `simpleperf` or `perfetto` binary, and a missing binary fails with `UNSUPPORTED_OPERATION` ([requirements](/docs/adc#read-performance-data))',
    ),
  }),
  documented('expo', 'Expo Simulators', {
    install: perDocs('Install: yes'),
  }),
  documented('run-cloud', 'run.cloud', {
    gestures: perDocs('Up to 2 fingers'),
    install: 'Install: yes, verified live 2026-12-11 on iOS; reinstall unverified',
    record: perDocs('Refused by its plugin'),
    logs: perDocs('Refused by its plugin'),
    settings: perDocs('Refused by its plugin'),
    clipboard: perDocs('Yes'),
  }),
  documented('simlock', 'Simlock pools', {
    install:
      'Simlock refuses worker paths with `INVALID_ARGS` reason `REFUSED_BY_SIMLOCK` and requires an upload (per the Simlock proxy docs); a public agent-device daemon refuses host paths with ' +
      `${HOST_INPUT_DENIED} (per the commands reference); install itself unverified`,
    fold: 'unverified (depends on the pool’s model)',
    'install-source':
      'Requires an HTTP(S) URL, or the CLI returns `INVALID_ARGS` (per the CLI argument check); URL installation unverified',
  }),
];

/** Row ids a column documents that the matrix does not have. */
export function unknownDocumentedRows(
  columns: readonly DocumentedColumn[],
  rowIds: ReadonlySet<string>,
): string[] {
  return columns.flatMap((column) =>
    Object.keys(column.cells)
      .filter((rowId) => !rowIds.has(rowId))
      .map((rowId) => `${column.id}: ${rowId}`),
  );
}
