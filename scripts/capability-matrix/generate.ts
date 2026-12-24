// `node scripts/capability-matrix/generate.ts [--write]` — renders
// `website/docs/docs/capabilities.md` from the collected matrix.
//
// Table cells, column sets, and the partial-support notes all come from
// `collect.ts`; this file adds the labels and links from `annotations.ts`. Columns
// whose command sets are identical print once. The page carries no version, and its dates come only from the documented columns,
// so it changes only when the facts or the annotations do.
// Without `--write` the script compares the page on disk against the generated
// page and fails when they differ, which is what the drift guard runs.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { commandRuntimeUseRequirements } from '@agent-device/command-registry/registry';
import { DOCUMENTED_COLUMNS, unknownDocumentedRows } from './documented-columns.ts';
import {
  MATRIX_SECTIONS,
  SCOPE_ROWS,
  type CellQualification,
  type FactRow,
} from './annotations.ts';
import { collectMatrix } from './run.ts';
import { groupIdenticalColumns, TARGETS, type Target, type TargetGroup } from './targets.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const PAGE_PATH = path.join('website', 'docs', 'docs', 'capabilities.md');

function targetById(id: string): Target {
  const target = TARGETS.find((candidate) => candidate.id === id);
  if (!target) throw new Error(`Unknown target "${id}".`);
  return target;
}

export type MatrixData = Readonly<{
  commands: readonly string[];
  support: ReadonlyMap<string, ReadonlySet<string>>;
  operations: ReadonlyMap<string, ReadonlySet<string>>;
  /** Admitted subjects by subject-scoped operation, per target id. */
  subjects: ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<string>>>;
}>;

async function collectPageData(): Promise<MatrixData> {
  const { commands, support, operations, subjects } = await collectMatrix();
  return {
    commands,
    support: new Map(Object.entries(support).map(([id, list]) => [id, new Set<string>(list)])),
    operations: new Map(
      Object.entries(operations).map(([id, list]) => [id, new Set<string>(list)]),
    ),
    subjects: subjectMaps(subjects),
  };
}

export function subjectMaps(
  subjects: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>,
): MatrixData['subjects'] {
  return new Map(
    Object.entries(subjects).map(([id, byOperation]) => [
      id,
      new Map(Object.entries(byOperation).map(([operation, list]) => [operation, new Set(list)])),
    ]),
  );
}

export type Column = Readonly<{
  /** Representative target id, whose facts answer for the whole group. */
  id: string;
  label: string;
  /** Cell text from the provider's documentation, by row id; other rows read "unverified". */
  documented?: Readonly<Record<string, string>>;
}>;

const DOCUMENTED_PROVIDER_COLUMNS: readonly Column[] = DOCUMENTED_COLUMNS.map(
  ({ id, label, cells }) => ({ id, label, documented: cells }),
);

/**
 * One column per distinct command set. A merged column of one provider's two
 * platforms prints the provider's short name; any other merge names each target
 * it covers, so a lone provider column always keeps its platform.
 */
function columnsForGroup(group: TargetGroup, data: MatrixData): Column[] {
  const ids = TARGETS.filter((target) => target.group === group).map((target) => target.id);
  return groupIdenticalColumns(ids, data.operations).map((merged) => {
    const targets = merged.ids.map((id) => targetById(id));
    const providers = new Set(
      targets.map((target) => (target.kind === 'cloud-webdriver' ? target.provider : target.id)),
    );
    const label =
      merged.ids.length > 1 && providers.size === 1
        ? (targets[0] as Extract<Target, { kind: 'cloud-webdriver' }>).mergeLabel
        : [...new Set(targets.map((target) => target.label))].join(' / ');
    return { id: merged.id, label };
  });
}

/** Commands no row reports, and commands a row names that the registry does not have. */
export function annotationSymmetry(
  commands: readonly string[],
  rows: readonly FactRow[],
): { readonly unrowed: readonly string[]; readonly unknown: readonly string[] } {
  const declared = rows.flatMap((row) => row.commands);
  const declaredSet = new Set(declared);
  const known = new Set(commands);
  return {
    unrowed: commands.filter((command) => !declaredSet.has(command)),
    unknown: [...new Set(declared.filter((command) => !known.has(command)))].sort(),
  };
}

/**
 * Commands the column's representative target does not support. A row and a
 * column may never disagree on a single command without the page losing that
 * detail, which is what the guard's split-row check prevents.
 */
function unsupportedCommands(row: FactRow, supported: ReadonlySet<string>): string[] {
  return row.commands.filter((command) => !supported.has(command));
}

/**
 * The cell text for one row and column, under one rule. The facts answer `Yes`
 * when every command in the row is admitted, `No` otherwise. A `Yes` — plain
 * or qualified — must account for the row's advertised operations
 * (see {@link advertisedOperations}): a plain `Yes` needs the column to admit
 * all of them; a qualified cell splits that same set into `admits`, checked
 * present, and `refuses`, checked absent. Nothing may be unaccounted for, so an
 * operation removed while the command stays admitted fails generation at every
 * kind of cell instead of quietly keeping its answer. A qualified cell stands
 * in for a `Yes` only; a `No` column takes no qualification.
 */
function answer(row: FactRow, column: Column, data: MatrixData): string {
  if (column.documented) return column.documented[row.id] ?? 'unverified';
  const supported = data.support.get(column.id);
  if (!supported) throw new Error(`No facts collected for column "${column.id}".`);
  const base = unsupportedCommands(row, supported).length === 0 ? 'Yes' : 'No';
  const qualification = row.cells?.[column.id];
  if (base === 'No' && qualification) {
    throw new Error(
      `Row "${row.id}" declares a cell for column "${column.id}" but the facts answer No; ` +
        'a qualified cell stands in for a Yes — move the limit to the row note.',
    );
  }
  if (base === 'Yes') {
    assertPartition(
      row.id,
      column.id,
      advertisedOperations(row),
      qualification?.admits ?? [],
      qualification?.refuses ?? [],
      data.operations.get(column.id) ?? new Set<string>(),
    );
    assertSubjects(row, column.id, qualification, data);
  }
  return qualification ? qualification.text : base;
}

/**
 * The subject check for subject-scoped operations, such as the settings `setSetting` changes. A
 * cell's declared `subjects` must equal what the facts admit. Otherwise a provider column that
 * runs the same device shape as a local column reads as "as on a local device": the subjects the
 * local column admits and this column refuses must equal the cell's `exceptSubjects`, which a
 * plain `Yes` leaves empty.
 */
function assertSubjects(
  row: FactRow,
  columnId: string,
  qualification: CellQualification | undefined,
  data: MatrixData,
): void {
  const context: SubjectContext = {
    advertised: advertisedOperations(row),
    admitted: data.subjects.get(columnId),
    mirror: mirroredLocalTarget(columnId),
    qualification,
    data,
  };
  const failing = [
    ...declaredSubjectFailures(context),
    ...exceptionPlacementFailures(context),
    ...mirroredSubjectFailures(context),
  ];
  if (failing.length > 0) {
    throw new Error(
      `Cell "${row.id}" x "${columnId}" does not hold against the subject facts: ` +
        `[${failing.join(', ')}]. Update the cell's subjects or exceptions in ` +
        'scripts/capability-matrix/annotations.ts and regenerate the page.',
    );
  }
}

type SubjectContext = Readonly<{
  advertised: readonly string[];
  admitted: ReadonlyMap<string, ReadonlySet<string>> | undefined;
  mirror: string | undefined;
  qualification: CellQualification | undefined;
  data: MatrixData;
}>;

function admittedFor(
  subjects: ReadonlyMap<string, ReadonlySet<string>> | undefined,
  operation: string,
): ReadonlySet<string> {
  return subjects?.get(operation) ?? new Set<string>();
}

function without(items: Iterable<string>, other: ReadonlySet<string>): string[] {
  return [...items].filter((item) => !other.has(item));
}

/** A declared `subjects` list must equal what the facts admit. */
function declaredSubjectFailures({
  advertised,
  admitted,
  qualification,
}: SubjectContext): string[] {
  return Object.entries(qualification?.subjects ?? {}).flatMap(([operation, declared]) => {
    const actual = admittedFor(admitted, operation);
    return [
      ...(advertised.includes(operation) ? [] : [`${operation} is not advertised by the row`]),
      ...without(declared, actual).map(
        (subject) => `${operation} refuses declared subject ${subject}`,
      ),
      ...without(actual, new Set(declared)).map(
        (subject) => `${operation} admits undeclared subject ${subject}`,
      ),
    ];
  });
}

/** `exceptSubjects` belongs only on a mirrored column, for an advertised operation. */
function exceptionPlacementFailures({
  advertised,
  mirror,
  qualification,
}: SubjectContext): string[] {
  return Object.keys(qualification?.exceptSubjects ?? {}).flatMap((operation) => {
    if (!mirror) return [`${operation} declares exceptions, but no local column mirrors it`];
    return advertised.includes(operation) ? [] : [`${operation} is not advertised by the row`];
  });
}

/**
 * On a mirrored column, for every advertised operation the cell neither lists nor refuses, the
 * subjects the local column admits and this column refuses must equal the cell's exceptions, and
 * this column must admit no subject the local column refuses.
 */
function mirroredSubjectFailures(context: SubjectContext): string[] {
  const { advertised, admitted, mirror, qualification, data } = context;
  if (!mirror) return [];
  const checked = advertised.filter(
    (operation) =>
      !qualification?.subjects?.[operation] && !qualification?.refuses?.includes(operation),
  );
  return checked.flatMap((operation) => {
    const local = admittedFor(data.subjects.get(mirror), operation);
    const actual = admittedFor(admitted, operation);
    const refused = new Set(without(local, actual));
    const excepted = qualification?.exceptSubjects?.[operation] ?? [];
    return [
      ...without(actual, local).map(
        (subject) => `${operation} admits ${subject}, which ${mirror} refuses`,
      ),
      ...without(refused, new Set(excepted)).map(
        (subject) => `${operation} refuses ${subject}, which ${mirror} admits`,
      ),
      ...without(excepted, refused).map(
        (subject) =>
          `${operation} declares exception ${subject}, which ${mirror} and this column agree on`,
      ),
    ];
  });
}

/** The local target with the same device shape as a provider target, if the matrix has one. */
function mirroredLocalTarget(columnId: string): string | undefined {
  const target = targetById(columnId);
  if (target.kind !== 'limrun') return undefined;
  const { platform, appleOs, kind } = target.device;
  return TARGETS.find(
    (local) =>
      local.kind === 'local' &&
      local.device.platform === platform &&
      local.device.appleOs === appleOs &&
      local.device.kind === kind &&
      local.device.target === target.device.target,
  )?.id;
}

/**
 * The operations a row's label promises. The default is every operation the
 * row's commands name in their declared uses, which is the union of the
 * actions a single request can select. A row narrows it where its commands
 * admit on any one of several uses and the row does not claim the rest: the
 * narrowed list says exactly what each of that row's `Yes` cells accounts for.
 */
function advertisedOperations(row: FactRow): readonly string[] {
  if (row.advertises) return row.advertises;
  return [
    ...new Set(
      row.commands.flatMap((command) => (commandRuntimeUseRequirements(command) ?? []).flat()),
    ),
  ];
}

/**
 * The one cell check, with no bypass. `admits` and `refuses` must name every
 * advertised operation exactly once between them, the facts must admit every
 * admitted operation and refuse every refused one. A plain `Yes` passes by
 * admitting the whole advertised set.
 */
function assertPartition(
  rowId: string,
  columnId: string,
  advertised: readonly string[],
  admits: readonly string[],
  refuses: readonly string[],
  available: ReadonlySet<string>,
): void {
  const failing = [
    ...undeclaredOrDuplicated(advertised, admits, refuses),
    ...factsDisagreements(advertised, admits, refuses, available),
  ];
  if (failing.length > 0) {
    throw new Error(
      `Cell "${rowId}" x "${columnId}" does not hold against the facts: [${failing.join(', ')}]. ` +
        'Update the cell in scripts/capability-matrix/annotations.ts and regenerate the page.',
    );
  }
}

/** The split itself: every named operation must be advertised, named once. */
function undeclaredOrDuplicated(
  advertised: readonly string[],
  admits: readonly string[],
  refuses: readonly string[],
): string[] {
  const failing: string[] = [];
  const seen = new Set<string>();
  for (const operation of [...admits, ...refuses]) {
    if (!advertised.includes(operation)) failing.push(`${operation} is not advertised by the row`);
    if (seen.has(operation)) failing.push(`${operation} is partitioned twice`);
    seen.add(operation);
  }
  return failing;
}

/** The facts: admits present, refuses absent, unpartitioned operations admitted. */
function factsDisagreements(
  advertised: readonly string[],
  admits: readonly string[],
  refuses: readonly string[],
  available: ReadonlySet<string>,
): string[] {
  const partitioned = new Set([...admits, ...refuses]);
  return [
    ...advertised
      .filter((operation) => !partitioned.has(operation) && !available.has(operation))
      .map((operation) => `${operation} is neither partitioned nor admitted`),
    ...admits.filter((operation) => !available.has(operation)),
    ...refuses.filter((operation) => available.has(operation)),
  ];
}

function tableFor(
  rows: readonly FactRow[],
  columns: readonly Column[],
  data: MatrixData,
): string[] {
  const lines = [
    `| Capability and reference |${columns.map((column) => ` ${column.label} |`).join('')}`,
    `| --- |${columns.map(() => ' --- |').join('')}`,
  ];
  for (const row of rows) {
    const cells = columns.map((column) => ` ${answer(row, column, data)} |`);
    lines.push(`| [${row.label}](${row.link}) |${cells.join('')}`);
  }
  return lines;
}

/** Row limits worth reading even when every cell answered Yes. */
function rowLimits(rows: readonly FactRow[]): string[] {
  return rows.filter((row) => row.note).map((row) => `- **${row.label}**: ${row.note as string}`);
}

const GROUPS: ReadonlyArray<{ readonly group: TargetGroup; readonly caption: string }> = [
  { group: 'local-mobile', caption: 'mobile targets' },
  { group: 'local-tv', caption: 'TV targets' },
  { group: 'local-desktop-web', caption: 'desktop and web targets' },
  { group: 'provider', caption: 'hosted provider sessions' },
];

/** Fails generation when the annotations, documented cells, or declared cells no longer fit the page. */
function assertPageHolds(
  data: MatrixData,
  rows: readonly FactRow[],
  columns: ReadonlyMap<TargetGroup, readonly Column[]>,
): void {
  const { unrowed, unknown } = annotationSymmetry(data.commands, rows);
  if (unrowed.length > 0 || unknown.length > 0) {
    throw new Error(
      `Capability annotations are out of sync with the command registry. Unrowed: ` +
        `[${unrowed.join(', ')}]; named but unknown: [${unknown.join(', ')}]. ` +
        `Update scripts/capability-matrix/annotations.ts.`,
    );
  }
  const unknownDocumented = unknownDocumentedRows(
    DOCUMENTED_COLUMNS,
    new Set(rows.map((row) => row.id)),
  );
  if (unknownDocumented.length > 0) {
    throw new Error(`Documented cells name unknown rows: [${unknownDocumented.join(', ')}].`);
  }
  // Every declared cell must land on a column that renders: when a facts change
  // merges its target into another column, the qualification would silently stop
  // applying, so generation fails until the cell is removed or the split returns.
  const rendered = new Set([...columns.values()].flat().map((column) => column.id));
  for (const row of rows) {
    for (const columnId of Object.keys(row.cells ?? {})) {
      if (!rendered.has(columnId)) {
        throw new Error(
          `Row "${row.id}" declares a cell for "${columnId}", which renders no column of its ` +
            'own. Drop the cell or split the targets apart in scripts/capability-matrix/.',
        );
      }
    }
  }
}

function columnsByGroup(data: MatrixData): Map<TargetGroup, Column[]> {
  return new Map(
    GROUPS.map(({ group }) => [
      group,
      [
        ...columnsForGroup(group, data),
        ...(group === 'provider' ? DOCUMENTED_PROVIDER_COLUMNS : []),
      ],
    ]),
  );
}

export function renderPage(data: MatrixData): string {
  const rows = MATRIX_SECTIONS.flatMap((section) => section.rows);
  const columns = columnsByGroup(data);
  assertPageHolds(data, rows, columns);

  const lines: string[] = [
    '---',
    'title: Capabilities',
    'description: Which commands each target supports, read from the runtime code that decides it.',
    '---',
    '',
    'The target tables below are generated from the runtime command-admission facts that back the `capabilities` command: a command that leaves the code leaves this page. Labels, limits, and integration rows are maintained beside the generator, and command availability does not establish support for every operation, subcommand, or device model.',
    '',
    '**Yes** means the facts admit every command in that row on the target and every operation the row advertises. **No** means at least one is refused. A qualified cell names the operations that answer there. Targets that share the same available operations print as one column.',
    '',
    'Physical iOS devices that `devicectl` does not return use the XCTest backend rather than CoreDevice, and `devices` can leave out one that macOS `usbmuxd` does not list. They support open/close, interactions, snapshots, and screenshots, while app inventory, installation, logs, performance sampling, recording, deep links, and launch arguments need CoreDevice.',
    '',
    'One capability depends on the agent machine rather than the target: system audio sampling works only when the daemon runs on macOS, which is what this page assumes, and it needs the `@agent-device/macos` plugin on that host — the sampler lives there — for a macOS, iOS simulator, or Android emulator session.',
    '',
    'Check the device in front of you rather than trusting a table:',
    '',
    '```bash',
    'agent-device capabilities --platform ios --device "iPhone 17 Pro"',
    'agent-device capabilities --session my-session --json',
    '```',
    '',
    'A provider column answers for that provider in its default configuration. Provider credentials, device selection, and artifact retrieval live on the provider pages. For the ADC, Expo Simulators, run.cloud, and Simlock pools columns of [DeviceRouter](https://agent-device.dev/router), a cell reads "per plugin docs" when it comes from the plugin documentation, "Supported by the plugin" when the plugin code confirms support, "per the commands reference" and "per the CLI argument check" when it comes from that source, "verified live" with a date when a live run confirmed it, and **unverified** when no source covers it yet. The provider router capabilities are listed on [Device clouds](/docs/device-clouds#devicerouter).',
    '',
  ];

  for (const section of MATRIX_SECTIONS) {
    lines.push(`## ${section.title}`, '');
    for (const { caption, group } of GROUPS) {
      const groupColumns = columns.get(group) as Column[];
      // Section and group in one heading, so search results and anchors stay distinct.
      lines.push(`### ${section.title}: ${caption}`, '');
      lines.push(...tableFor(section.rows, groupColumns, data), '');
    }
    const limits = rowLimits(section.rows);
    if (limits.length > 0) {
      lines.push('What a **Yes** does not claim:', '', ...limits, '');
    }
  }

  lines.push('## Capabilities that are not per-device commands', '');
  lines.push(
    'These come with the tool rather than with a target, so no column above decides them.',
    '',
  );
  lines.push('| Capability | What it needs | Where it is documented |');
  lines.push('| --- | --- | --- |');
  for (const row of SCOPE_ROWS) {
    lines.push(`| ${row.label} | ${row.scope} | [${row.label}](${row.link}) |`);
  }
  lines.push('');
  return `${lines.join('\n')}\n`;
}

/** Line-by-line difference between the committed page and the generated one. */
export function firstDifference(committed: string, generated: string): string {
  const a = committed.split('\n');
  const b = generated.split('\n');
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    if (a[index] !== b[index]) {
      return (
        `- line ${index + 1}\n` +
        `  committed: ${a[index] ?? '(end of file)'}\n` +
        `  generated: ${b[index] ?? '(end of file)'}`
      );
    }
  }
  return '(none)';
}

/**
 * The drift report between the committed page and the generated one, or null
 * when they agree. The page carries no version, so it is compared whole.
 */
export function driftReport(committed: string, generated: string): string | null {
  if (committed === generated) return null;
  return (
    `${PAGE_PATH} is stale. Run \`pnpm generate:capabilities\`.\nFirst difference:\n` +
    firstDifference(committed, generated)
  );
}

async function main(argv: readonly string[]): Promise<number> {
  const page = renderPage(await collectPageData());
  const target = path.join(REPO_ROOT, PAGE_PATH);
  const committed = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
  if (!argv.includes('--write')) {
    const drift = driftReport(committed, page);
    if (drift === null) {
      process.stdout.write(`${PAGE_PATH} is current.\n`);
      return 0;
    }
    process.stderr.write(`${drift}\n`);
    return 1;
  }
  if (committed === page) {
    process.stdout.write(`${PAGE_PATH} unchanged.\n`);
    return 0;
  }
  fs.writeFileSync(target, page);
  process.stdout.write(`Wrote ${PAGE_PATH}.\n`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exit(await main(process.argv.slice(2)));
}
