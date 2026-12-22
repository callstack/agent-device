import { isRecord } from '@agent-device/kernel/record';
import { androidFieldValue } from '@agent-device/contracts/snapshot';
import { parseAndroidComponent } from '../app-parsers.ts';
import type { AppStateRuntimeResult } from '@agent-device/contracts/app-state-runtime';
import { parseApksimJson, type Control } from './control.ts';
import { snapshotViewportSizeFrom } from '@agent-device/kernel/rect';
import { AppError } from '@agent-device/kernel/errors';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import type { SnapshotResult } from '@agent-device/contracts/snapshot-runtime';
import { stampSnapshotIdentity } from '@agent-device/contracts/snapshot-producers';

function invalidResponse(source = 'dump-views'): never {
  throw new AppError('COMMAND_FAILED', 'Invalid apksim ' + source + ' response.');
}

function record(value: unknown, source = 'dump-views') {
  if (!isRecord(value)) invalidResponse(source);
  return value;
}

function string(value: unknown) {
  return typeof value === 'string' && value.length ? value : undefined;
}

function bool(value: unknown) {
  return typeof value === 'boolean' ? value : undefined;
}

function readView(
  view: Record<string, unknown>,
  index: number,
  depth: number,
  parentIndex?: number,
): RawSnapshotNode {
  const bounds: unknown = view.bounds;
  if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isFinite))
    invalidResponse();
  const [x, y, right, bottom] = bounds as [number, number, number, number];
  const type = string(view.class);
  const text = string(view.text);
  const desc = string(view.desc) ?? string(view.contentDescription);
  const value = androidFieldValue({ type, text: text ?? '' });
  return {
    index,
    depth,
    parentIndex,
    type,
    label: text ?? desc,
    value,
    text: !text && desc ? '' : undefined,
    contentDescription: text && desc !== text ? desc : undefined,
    identifier:
      string(view.resourceId) ??
      string(view.id) ??
      (typeof view.id === 'number' && view.id > 0 ? String(view.id) : undefined),
    rect: { x, y, width: right - x, height: bottom - y },
    editable: value !== undefined || undefined,
    focusable: bool(view.focusable),
    selected: bool(view.selected),
    enabled: bool(view.enabled),
    clickable: bool(view.clickable),
    focused: bool(view.focused),
    visibleToUser: bool(view.shown),
    scrollable: bool(view.scrollable),
  };
}

function displayMetrics(value: unknown, source = 'dump-views') {
  const { width, height, densityDpi, rotation } = record(value, source);
  if (typeof width !== 'number' || typeof height !== 'number') invalidResponse(source);
  const viewport = snapshotViewportSizeFrom({ x: 0, y: 0, width, height });
  if (!viewport) invalidResponse(source);
  const pixelDensity =
    typeof densityDpi === 'number' && Number.isFinite(densityDpi) && densityDpi > 0
      ? densityDpi / 160
      : undefined;
  return { viewport, pixelDensity, rotation };
}

export async function readDisplay(control: Control, signal?: AbortSignal) {
  const display = parseApksimJson(await control('display', signal));
  return displayMetrics(display, 'display');
}

export function parseViews(bytes: Buffer) {
  const dump = record(parseApksimJson(bytes));
  const { viewport, pixelDensity, rotation } = displayMetrics(dump.display);
  if (!Array.isArray(dump.windows)) invalidResponse();
  const nodes: RawSnapshotNode[] = [];
  function visit(raw: unknown, depth: number, bundleId: string | undefined, parentIndex?: number) {
    if (depth > 512) invalidResponse();
    const view = record(raw);
    const index = nodes.length;
    nodes.push({ ...readView(view, index, depth, parentIndex), bundleId });
    if (view.children === undefined) return;
    if (!Array.isArray(view.children)) invalidResponse();
    for (const child of view.children) visit(child, depth + 1, bundleId, index);
  }
  let focusedTitle: string | undefined;
  for (const item of dump.windows) {
    const window = record(item);
    if (window.focused) focusedTitle = string(window.title);
    if (window.root)
      visit(window.root, 0, parseAndroidComponent(string(window.title) ?? '')?.package);
  }
  const snapshot = stampSnapshotIdentity(
    {
      nodes,
      viewport,
      androidSnapshot: { backend: 'apksim' as const, pixelDensity },
    },
    { backend: 'android', producer: 'apksim-views' },
  ) satisfies SnapshotResult;
  return { snapshot, focusedTitle, viewport, pixelDensity, rotation };
}

export async function readApksimState(
  control: Control,
  signal?: AbortSignal,
): Promise<AppStateRuntimeResult> {
  const state = record(parseApksimJson(await control('input state', signal)), 'input state');
  return parseAndroidComponent(string(state.focusedTitle) ?? '') ?? {};
}

/** Whether a window of the instance belongs to an activity of this package. */
export async function showsPackage(
  control: Control,
  packageName: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const { windows } = record(parseApksimJson(await control('windows', signal)), 'windows');
  if (!Array.isArray(windows)) invalidResponse('windows');
  return windows.some(
    (window) =>
      parseAndroidComponent(string(record(window, 'windows').activity) ?? '')?.package ===
      packageName,
  );
}

export async function captureViews(control: Control, signal: AbortSignal): Promise<SnapshotResult> {
  const before = await readDisplay(control, signal);
  const dump = parseViews(await control('dump-views', signal));
  const after = await readDisplay(control, signal);
  const stable = [before, after].every(
    ({ viewport, rotation }) =>
      viewport.width === dump.viewport.width &&
      viewport.height === dump.viewport.height &&
      rotation === dump.rotation,
  );
  return stable ? dump.snapshot : { ...dump.snapshot, viewport: undefined };
}
