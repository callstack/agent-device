import { BlockList, isIP } from 'node:net';

export type ResolvedAddress = Readonly<{ address: string; family: 4 | 6 }>;

type InterfaceAddresses = Readonly<
  Record<string, readonly Readonly<{ address: string }>[] | undefined>
>;

type AdmittedAddress = Readonly<{
  ok: true;
  hostname: string;
  address: string;
  family: 4 | 6;
}>;

type RefusedAddress = Readonly<{
  ok: false;
  reason: 'invalid_destination' | 'non_public_address' | 'local_interface_address';
}>;

export type PublicDestinationAddress = AdmittedAddress | RefusedAddress;
type CandidateDecision = Readonly<{ ok: true; candidate: ResolvedAddress }> | RefusedAddress;

const deniedIpv4 = new BlockList();
for (const [subnet, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  deniedIpv4.addSubnet(subnet, prefix, 'ipv4');
}

// Classifies one connection's complete DNS answer set. The proxy must call it again for each new connection.
export function admitPublicDestinationAddress(
  rawHostname: string,
  answers: readonly ResolvedAddress[],
  interfaces: InterfaceAddresses,
): PublicDestinationAddress {
  const hostname = normalizeHostname(rawHostname);
  if (hostname === undefined) return { ok: false, reason: 'invalid_destination' };

  const literal = parseAddress(hostname);
  const candidates = literal === undefined ? answers : [literal];
  if (candidates.length === 0) return { ok: false, reason: 'invalid_destination' };

  const localAddresses = collectLocalAddresses(interfaces);
  if (localAddresses === undefined) return { ok: false, reason: 'invalid_destination' };
  const decision = selectAdmittedCandidate(candidates, localAddresses);
  if (!decision.ok) return decision;
  return { ok: true, hostname, ...decision.candidate };
}

function collectLocalAddresses(interfaces: InterfaceAddresses): ReadonlySet<string> | undefined {
  const localAddresses = new Set<string>();
  for (const group of Object.values(interfaces)) {
    for (const entry of group ?? []) {
      const local = parseAddress(entry.address.split('%', 1)[0] ?? '');
      if (local === undefined) return undefined;
      localAddresses.add(`${local.family}:${local.address}`);
    }
  }
  return localAddresses;
}

function selectAdmittedCandidate(
  candidates: readonly ResolvedAddress[],
  localAddresses: ReadonlySet<string>,
): CandidateDecision {
  let selected: ResolvedAddress | undefined;
  for (const candidate of candidates) {
    const decision = classifyCandidate(candidate, localAddresses);
    if (!decision.ok) return decision;
    selected ??= decision.candidate;
  }
  return selected === undefined
    ? { ok: false, reason: 'invalid_destination' }
    : { ok: true, candidate: selected };
}

function classifyCandidate(
  candidate: ResolvedAddress,
  localAddresses: ReadonlySet<string>,
): CandidateDecision {
  const parsed = parseAddress(candidate.address);
  const mappedIpv4 =
    candidate.family === 6 && parsed?.family === 4 && isIP(candidate.address) === 6;
  if (parsed === undefined || (parsed.family !== candidate.family && !mappedIpv4)) {
    return { ok: false, reason: 'invalid_destination' };
  }
  if (parsed.family !== 4 || deniedIpv4.check(parsed.address, 'ipv4'))
    return { ok: false, reason: 'non_public_address' };
  if (localAddresses.has(`${parsed.family}:${parsed.address}`)) {
    return { ok: false, reason: 'local_interface_address' };
  }
  return { ok: true, candidate: parsed };
}

function normalizeHostname(raw: string): string | undefined {
  if (!raw || /[\s@/?#%\\]/u.test(raw)) return undefined;
  const ipv6 = isIP(raw) === 6;
  if (!ipv6 && raw.includes(':') && !(raw.startsWith('[') && raw.endsWith(']'))) {
    return undefined;
  }
  const authority = ipv6 ? `[${raw}]` : raw;
  try {
    const url = new URL(`http://${authority}/`);
    if (
      url.username ||
      url.password ||
      url.port ||
      url.pathname !== '/' ||
      url.search ||
      url.hash
    ) {
      return undefined;
    }
    return url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
  } catch {
    return undefined;
  }
}

function parseAddress(address: string): ResolvedAddress | undefined {
  if (address.includes('%')) return undefined;
  const family = isIP(address);
  if (family === 4) return { address, family };
  if (family !== 6) return undefined;
  let normalized: string;
  try {
    normalized = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  } catch {
    return undefined;
  }
  const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/u.exec(normalized);
  if (mapped) {
    const high = Number.parseInt(mapped[1] ?? '', 16);
    const low = Number.parseInt(mapped[2] ?? '', 16);
    if (high > 0xffff || low > 0xffff) return undefined;
    return {
      address: `${high >>> 8}.${high & 255}.${low >>> 8}.${low & 255}`,
      family: 4,
    };
  }
  return { address: normalized, family: 6 };
}
