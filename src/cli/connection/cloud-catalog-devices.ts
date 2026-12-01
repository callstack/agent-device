import { asCloudRecord, isCloudText } from '../cloud-response.ts';
import type { CloudVendorRow } from './cloud-catalog.ts';

type Os = { name: string };
type Device = { id: string; name: string; form: string; os?: unknown };
export type CatalogDetails = {
  displayName?: unknown;
  devices?: unknown;
  models?: unknown;
  os?: unknown;
  traits?: unknown;
  stats?: unknown;
  recent?: unknown;
};
type Filters = { platform?: string; form?: string; device?: string; os?: string };
const forms = ['phone', 'tablet', 'watch', 'tv', 'headset'];
function escapeText(value: string): string {
  return value
    .replaceAll('\n', String.raw`\n`)
    .replaceAll('\r', String.raw`\r`)
    .replaceAll('\t', String.raw`\t`);
}
function devices(value: unknown): Device[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Device => {
    const row = asCloudRecord(item);
    return (
      !!row &&
      isCloudText(row.id) &&
      isCloudText(row.name) &&
      typeof row.form === 'string' &&
      forms.includes(row.form)
    );
  });
}
function versions(value: unknown): Os[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Os => {
    const row = asCloudRecord(item);
    return !!row && isCloudText(row.name);
  });
}
function matchesOs(name: string, query: string, platform: string): boolean {
  const parse = (value: string) =>
    value
      .trim()
      .toLowerCase()
      .match(/^(?:(\D+?)\s+)?(\d+)/);
  const actual = parse(name);
  const wanted = parse(query);
  return (
    !!actual &&
    !!wanted &&
    actual[2] === wanted[2] &&
    (!wanted[1] || (actual[1] ?? platform.toLowerCase()) === wanted[1])
  );
}
function modelVersions(model: Device, row: CloudVendorRow, os?: string): Os[] {
  const all = versions(model.os ?? row.os);
  return os ? all.filter((version) => matchesOs(version.name, os, row.platform)) : all;
}
export function filterCatalog(rows: CloudVendorRow[], filters: Filters): CloudVendorRow[] {
  if (!filters.platform && !filters.form && !filters.device && !filters.os) return rows;
  return rows.flatMap((row) => filterRow(row, filters));
}
function filterRow(row: CloudVendorRow, filters: Filters): CloudVendorRow[] {
  if (filters.platform && row.platform.toLowerCase() !== filters.platform.toLowerCase()) return [];
  if (!filters.form && !filters.device && !filters.os) return [row];
  const all = [...devices(row.devices), ...devices(row.models)];
  if (!all.length) return filterLegacy(row, filters);
  const select = (value: unknown) =>
    devices(value).filter((model) => matchesDevice(model, row, filters));
  const selectedDevices = select(row.devices);
  const selectedModels = select(row.models);
  if (!selectedDevices.length && !selectedModels.length) return [];
  return [
    {
      ...row,
      ...(Array.isArray(row.devices) && { devices: selectedDevices }),
      ...(Array.isArray(row.models) && { models: selectedModels }),
    },
  ];
}
function filterLegacy(row: CloudVendorRow, filters: Filters): CloudVendorRow[] {
  if (filters.form || filters.device) return [];
  return filters.os && !versions(row.os).some((os) => matchesOs(os.name, filters.os!, row.platform))
    ? []
    : [row];
}
function matchesDevice(model: Device, row: CloudVendorRow, filters: Filters): boolean {
  return (
    (!filters.form || model.form === filters.form) &&
    (!filters.device || model.id === filters.device) &&
    (!filters.os || modelVersions(model, row, filters.os).length > 0)
  );
}
function mergeModels(row: CloudVendorRow): Device[] {
  const merged = new Map<string, Device>();
  for (const model of [...devices(row.devices), ...devices(row.models)]) {
    const prior = merged.get(model.id);
    if (!prior) {
      merged.set(model.id, model);
      continue;
    }
    const names = new Set(versions(prior.os ?? row.os).map((os) => os.name));
    const combined = [...versions(prior.os ?? row.os)];
    for (const os of versions(model.os ?? row.os)) {
      if (!names.has(os.name)) {
        names.add(os.name);
        combined.push(os);
      }
    }
    merged.set(model.id, { ...prior, os: combined });
  }
  return [...merged.values()];
}
export function formatCatalog(rows: CloudVendorRow[], filters: Filters = {}): string {
  const groups = new Map<
    string,
    { model: Device; platform: string; offers: { row: CloudVendorRow; model: Device }[] }
  >();
  const legacy: string[] = [];
  for (const row of rows) {
    const models = mergeModels(row);
    if (!models.length) {
      legacy.push(formatCloudVendorRow(row));
      continue;
    }
    for (const model of models) {
      const key = JSON.stringify([row.platform.toLowerCase(), model.id]);
      const group = groups.get(key) ?? { model, platform: row.platform, offers: [] };
      group.offers.push({ row, model });
      groups.set(key, group);
    }
  }
  const result = [...groups.values()].map(({ model, platform, offers }) =>
    [
      `${escapeText(model.name)} (${escapeText(model.id)}, ${escapeText(model.form)}, ${escapeText(platform)})`,
      ...offers.map(({ row, model: offerModel }) => formatOffer(row, offerModel, filters.os)),
    ].join('\n'),
  );
  return [...result, ...legacy].join('\n');
}
function formatOffer(row: CloudVendorRow, model: Device, os?: string): string {
  const minimum = row.minMinutes === undefined ? '' : `  minimum: ${row.minMinutes} min`;
  const stats = asCloudRecord(row.stats);
  const recent = asCloudRecord(row.recent);
  const rawSeconds = stats?.connectSecondsP50 ?? recent?.connectSecondsP50;
  const time =
    typeof rawSeconds === 'number' && Number.isFinite(rawSeconds) && rawSeconds >= 0
      ? `  typical connect: ${rawSeconds} s`
      : '';
  const trait = asCloudRecord(row.traits)?.isolation;
  const isolation = isCloudText(trait) ? `  isolation: ${escapeText(trait)}` : '';
  const live = row.availability
    ? `  availability: ${escapeText(row.availability.state)}${row.availability.reason ? ` (${escapeText(row.availability.reason)})` : ''}`
    : '';
  const name =
    isCloudText(row.displayName) && row.displayName !== row.vendor
      ? `${escapeText(row.displayName)} (${escapeText(row.vendor)})`
      : escapeText(row.vendor);
  const capabilities = row.capabilities.map(escapeText).join(', ') || 'none';
  const osNames = modelVersions(model, row, os).map((version) => escapeText(version.name));
  return `  ${name}  OS: ${osNames.join(', ') || 'unknown'}  $${formatRate(row.usdPerMinute)}/min${minimum}${time}${isolation}  live view: ${row.viewer ? 'yes' : 'no'}  available: ${row.available ? 'yes' : 'no'}${live}  capabilities: ${capabilities}`;
}
export function formatCloudVendorRow(row: CloudVendorRow): string {
  const minimum = row.minMinutes === undefined ? '' : `  minimum: ${row.minMinutes} min`;
  const { availability } = row;
  const live = availability
    ? `  availability: ${escapeText(availability.state)}${availability.reason ? ` (${escapeText(availability.reason)})` : ''}`
    : '';
  return `${escapeText(row.vendor)} ${escapeText(row.platform)}  $${formatRate(row.usdPerMinute)}/min${minimum}  capabilities: ${row.capabilities.map(escapeText).join(', ') || 'none'}  live view: ${row.viewer ? 'yes' : 'no'}  available: ${row.available ? 'yes' : 'no'}${live}`;
}
function formatRate(rate: number): string {
  if (rate === 0) return '0.00';
  return rate
    .toFixed(Math.min(20, Math.max(2, 3 - Math.floor(Math.log10(Math.abs(rate))))))
    .replace(/(\.\d{2}.*?)0+$/, '$1');
}
