import {
  followUpRuntimeLaunchUrl,
  parseOpenPositionals,
} from '@agent-device/contracts/application-lifecycle-interaction';
import type { OpenApplicationInput } from '@agent-device/contracts/application-lifecycle-runtime';
import { isDeepLinkTarget } from '@agent-device/contracts/command';
import {
  AppError,
  discloseUnclassifiedDispatch,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import { commandRejected, type Control } from './control.ts';

const APKSIM_LINK_REASONS = {
  // APKSim did not open the link in the app. The app may declare no activity for that link.
  notOpened: { reason: 'android_apksim_link_not_opened' },
} as const satisfies ReasonTable<'open'>;

/** An open that asks for a link this owner cannot accept, refused before any launch. */
// APKSim reads the link before it stops or launches anything, so a refusal here dispatched nothing.
function parsedOpenPositionals(positionals: readonly string[]): { app?: string; url?: string } {
  try {
    return parseOpenPositionals(positionals);
  } catch (error) {
    throw error instanceof AppError ? discloseUnclassifiedDispatch(error, 'no') : error;
  }
}

export function refuseLink(message: string): AppError {
  return new AppError('INVALID_ARGS', message, { dispatched: 'no' });
}

/** The link this open delivers: a URL target, the URL after the app, or the launch URL. */
export function requestedLink(input: OpenApplicationInput): string | undefined {
  const launchUrl = followUpRuntimeLaunchUrl(input);
  const { app = '', url } = parsedOpenPositionals(
    launchUrl === undefined ? input.positionals : [...input.positionals, launchUrl],
  );
  const link = isDeepLinkTarget(app) ? app : url;
  if (link === undefined) return undefined;
  if (input.execution.activity)
    throw refuseLink('Activity override is not supported when opening a URL');
  return link.trim();
}

/**
 * Opens a link in the running app. Without a package, APKSim passes a web, mail or map link that no
 * activity handles to the Mac, so every link names the package that runs in the instance.
 */
export async function startLink(
  control: Control,
  packageName: string,
  link: string,
  signal: AbortSignal,
): Promise<void> {
  const args = ['start', '-W', '-a', 'android.intent.action.VIEW', '-d', link, '-p', packageName];
  let reply: string;
  try {
    reply = (await control('am ' + JSON.stringify(args), signal)).toString();
  } catch (error) {
    throw commandRejected(error) ? linkNotOpened() : error;
  }
  if (!reply.split('\n').some((line) => line.startsWith(`Activity: ${packageName}/`)))
    throw linkNotOpened();
}

// A rejection can follow a started activity, so the link may have reached the app.
function linkNotOpened(): AppError {
  return new AppError('COMMAND_FAILED', 'apksim did not open the link in the app.', {
    reason: APKSIM_LINK_REASONS.notOpened.reason,
    dispatched: 'unknown',
    hint: 'Check that the app declares an activity for this link. APKSim links open only in the app.',
  });
}
