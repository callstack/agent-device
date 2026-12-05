export function stripUndefined<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;
}

export { canonicalJson } from '@agent-device/kernel/collections';
export { pointInsideRect } from '@agent-device/kernel/rect-center';

export function normalizeText(value: string): string {
  return value.trim().toLowerCase().replaceAll(/\s+/g, ' ');
}
