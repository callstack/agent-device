import { AppError } from '@agent-device/kernel/errors';
import type { DaemonProxyOptions } from './daemon-proxy.ts';

export const INSECURE_UPSTREAM_HINT = 'Use https, a loopback upstream, or your own upstreamFetch.';

export type ProxyUpstreamTarget = Readonly<{ baseUrl: string; token: string }>;
export type ProxyUpstreamResolve = () => Promise<ProxyUpstreamTarget>;

export function createProxyUpstream(options: DaemonProxyOptions) {
  const { upstreamResolve, upstreamFetch } = options;
  let target = normalizeTarget(
    { baseUrl: options.upstreamBaseUrl, token: options.upstreamToken },
    'initial',
  );
  const admission = admit(target.baseUrl);
  // Admission can finish before the first request awaits its verdict.
  void admission.catch(() => {});
  let pending: Promise<ProxyUpstreamTarget> | undefined;

  async function admit(url: string) {
    if (upstreamFetch) return;
    const { admitCredentialDestination } =
      await import('@agent-device/host-kit/credential-admission');
    await admitCredentialDestination(url, {}, INSECURE_UPSTREAM_HINT);
  }

  async function current() {
    await admission;
    return target;
  }

  async function refresh(resolve: ProxyUpstreamResolve) {
    await admission;
    const next = normalizeTarget(await resolve(), 'resolved');
    if (next.baseUrl !== target.baseUrl) await admit(next.baseUrl);
    target = next;
    return target;
  }

  return {
    managed: Boolean(upstreamResolve),
    isCurrent: options.upstreamIsCurrent,
    current,
    resolve() {
      if (!upstreamResolve) return current();
      pending ??= refresh(upstreamResolve).finally(() => {
        pending = undefined;
      });
      return pending;
    },
  };
}

function normalizeTarget({ baseUrl, token }: ProxyUpstreamTarget, source: 'initial' | 'resolved') {
  return {
    baseUrl: normalizeBaseUrl(
      baseUrl,
      source === 'initial' ? 'upstreamBaseUrl' : 'upstreamResolve.baseUrl',
    ),
    token: normalizeToken(token, source === 'initial' ? 'upstreamToken' : 'upstreamResolve.token'),
  };
}

function normalizeBaseUrl(value: string, label: string): string {
  const parsed = URL.parse(value);
  if (
    !parsed ||
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.username ||
    parsed.password
  ) {
    // The raw URL can contain credentials, including when parsing fails.
    throw new AppError('INVALID_ARGS', `Invalid ${label}`);
  }
  return parsed.toString().replace(/\/+$/, '');
}

export function normalizeToken(value: string, label: string): string {
  const token = value.trim();
  if (!token) {
    throw new AppError('INVALID_ARGS', `Proxy ${label} is required.`);
  }
  return token;
}
