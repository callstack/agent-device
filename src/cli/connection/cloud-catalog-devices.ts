import { asCloudRecord, isCloudText } from '../cloud-response.ts';
import type { CloudVendorRow } from './cloud-catalog.ts';

type Os = { name: string; default?: boolean };
type Device = {
  id: string;
  name: string;
  form: string;
  os?: Os[];
  default?: boolean;
  alpha?: boolean;
};
export type CatalogDetails = {
  displayName?: string;
  devices?: Device[];
  models?: Device[];
  os?: Os[];
  traits?: { isolation?: string };
  stats?: { connectSecondsP50?: number; connectSecondsP90?: number };
  recent?: { connectSecondsP50?: number; connectSecondsP90?: number };
};
type Filters = { platform?: string; form?: string; device?: string; os?: string };
const forms = ['phone', 'tablet', 'watch', 'tv', 'headset'];
const optional = (value: unknown, check: (v: unknown) => boolean) =>
  value === undefined || check(value);
const bool = (v: unknown) => typeof v === 'boolean';
const number = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
function validOs(value: unknown): boolean {
  const row = asCloudRecord(value);
  return !!row && isCloudText(row.name) && optional(row.default, bool);
}
function validDevice(value: unknown): boolean {
  const row = asCloudRecord(value);
  return (
    !!row &&
    isCloudText(row.id) &&
    isCloudText(row.name) &&
    typeof row.form === 'string' &&
    forms.includes(row.form) &&
    optional(row.os, (v) => Array.isArray(v) && v.every(validOs)) &&
    optional(row.default, bool) &&
    optional(row.alpha, bool)
  );
}
function validStats(value: unknown): boolean {
  const row = asCloudRecord(value);
  return (
    !!row && optional(row.connectSecondsP50, number) && optional(row.connectSecondsP90, number)
  );
}
export function isCatalogDetails(row: Record<string, unknown>): boolean {
  return (
    optional(row.displayName, isCloudText) &&
    optional(row.devices, (v) => Array.isArray(v) && v.every(validDevice)) &&
    optional(row.models, (v) => Array.isArray(v) && v.every(validDevice)) &&
    optional(row.os, (v) => Array.isArray(v) && v.every(validOs)) &&
    optional(row.traits, (v) => {
      const traits = asCloudRecord(v);
      return !!traits && optional(traits.isolation, isCloudText);
    }) &&
    optional(row.stats, validStats) &&
    optional(row.recent, validStats)
  );
}
function matchesOs(name: string, query: string): boolean {
  const a = name.toLowerCase().trim();
  const b = query.toLowerCase().trim();
  return (
    a === b ||
    (a.startsWith(b) && /^[.\s]/.test(a.slice(b.length))) ||
    (/^\d+(?:\.\d+)*$/.test(b) &&
      new RegExp(`(?:^|\\s)${b.replaceAll('.', String.raw`\.`)}(?:\\.|$)`).test(a))
  );
}
export function filterCatalog(rows: CloudVendorRow[], filters: Filters): CloudVendorRow[] {
  if (!filters.platform && !filters.form && !filters.device && !filters.os) return rows;
  return rows.flatMap((row) => filterRow(row, filters));
}
function filterRow(row: CloudVendorRow, filters: Filters): CloudVendorRow[] {
  if (filters.platform && row.platform.toLowerCase() !== filters.platform.toLowerCase()) return [];
  if (!filters.form && !filters.device && !filters.os) return [row];
  if (!row.devices?.length && !row.models?.length) return filterLegacy(row, filters);
  return filterModels(row, filters);
}
function filterLegacy(row: CloudVendorRow, filters: Filters): CloudVendorRow[] {
  if (filters.form || filters.device) return [];
  return filters.os && !(row.os ?? []).some((os) => matchesOs(os.name, filters.os!)) ? [] : [row];
}
function filterModels(row: CloudVendorRow, filters: Filters): CloudVendorRow[] {
  const select = (devices: Device[]) =>
    devices.filter((device) => matchesDevice(device, row, filters));
  const devices = row.devices && select(row.devices);
  const models = row.models && select(row.models);
  if (!devices?.length && !models?.length) return [];
  return [{ ...row, ...(devices && { devices }), ...(models && { models }) }];
}
function matchesDevice(device: Device, row: CloudVendorRow, filters: Filters): boolean {
  return (
    (!filters.form || device.form === filters.form) &&
    (!filters.device || device.id === filters.device) &&
    (!filters.os || (device.os ?? row.os ?? []).some((os) => matchesOs(os.name, filters.os!)))
  );
}
export function formatCatalog(rows: CloudVendorRow[]): string {
  const groups = new Map<
    string,
    { device: Device; offers: { row: CloudVendorRow; device: Device }[] }
  >();
  const legacy: string[] = [];
  for (const row of rows) {
    const devices = [...(row.devices ?? []), ...(row.models ?? [])].filter(
      (device, index, all) =>
        all.findIndex(
          (other) =>
            other.id === device.id && other.name === device.name && other.form === device.form,
        ) === index,
    );
    if (!devices.length) {
      legacy.push(formatCloudVendorRow(row));
      continue;
    }
    for (const device of devices) {
      const key = JSON.stringify([device.id, device.name, device.form]);
      const group = groups.get(key) ?? { device, offers: [] };
      group.offers.push({ row, device });
      groups.set(key, group);
    }
  }
  const result = [...groups.values()].map(({ device, offers }) => {
    const versions = [
      ...new Set(
        offers.flatMap(({ row, device: model }) => (model.os ?? row.os ?? []).map((os) => os.name)),
      ),
    ];
    const lines = [
      `${device.name} (${device.id}, ${device.form})`,
      `  OS: ${versions.join(', ') || 'unknown'}`,
    ];
    for (const { row } of offers) lines.push(formatOffer(row));
    return lines.join('\n');
  });
  return [...result, ...legacy].join('\n');
}

function formatOffer(row: CloudVendorRow): string {
  const minimum = row.minMinutes === undefined ? '' : `  minimum: ${row.minMinutes} min`;
  const seconds = row.stats?.connectSecondsP50 ?? row.recent?.connectSecondsP50;
  const time = seconds === undefined ? '' : `  typical connect: ${seconds} s`;
  const isolation =
    row.traits?.isolation === undefined ? '' : `  isolation: ${row.traits.isolation}`;
  const live = row.availability
    ? `  availability: ${row.availability.state}${row.availability.reason ? ` (${row.availability.reason})` : ''}`
    : '';
  return `  ${row.displayName ?? row.vendor}  $${formatRate(row.usdPerMinute)}/min${minimum}${time}${isolation}  live view: ${row.viewer ? 'yes' : 'no'}  available: ${row.available ? 'yes' : 'no'}${live}`;
}

export function formatCloudVendorRow(row: CloudVendorRow): string {
  const minimum = row.minMinutes === undefined ? '' : `  minimum: ${row.minMinutes} min`;
  const { availability } = row;
  const live = availability
    ? `  availability: ${availability.state}${availability.reason ? ` (${availability.reason})` : ''}`
    : '';
  return `${row.vendor} ${row.platform}  $${formatRate(row.usdPerMinute)}/min${minimum}  capabilities: ${row.capabilities.join(', ') || 'none'}  live view: ${row.viewer ? 'yes' : 'no'}  available: ${row.available ? 'yes' : 'no'}${live}`;
}

function formatRate(rate: number): string {
  if (rate === 0) return '0.00';
  return rate
    .toFixed(Math.min(20, Math.max(2, 3 - Math.floor(Math.log10(Math.abs(rate))))))
    .replace(/(\.\d{2}.*?)0+$/, '$1');
}
