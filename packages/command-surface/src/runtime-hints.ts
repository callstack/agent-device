import type { SessionRuntimeHints } from '@agent-device/kernel/contracts';

export type CommandRuntimeHintInput = Pick<
  SessionRuntimeHints,
  'metroHost' | 'metroPort' | 'bundleUrl' | 'launchUrl'
>;

export function withCommandRuntimeHints<TInput extends CommandRuntimeHintInput>(
  input: TInput,
): Omit<TInput, keyof CommandRuntimeHintInput> & { runtime?: SessionRuntimeHints } {
  const { metroHost, metroPort, bundleUrl, launchUrl, ...rest } = input;
  const runtime = { metroHost, metroPort, bundleUrl, launchUrl };
  return Object.values(runtime).some((value) => value !== undefined) ? { ...rest, runtime } : rest;
}
