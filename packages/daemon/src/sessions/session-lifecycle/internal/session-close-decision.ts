import type { DaemonRequest } from '../../../types.ts';
import type { SessionState } from '../../../core/session-state.ts';
import { isWebSession } from '../../web-session-names.ts';

export type PlatformCloseDecision =
  | Readonly<{ action: 'close'; positionals: string[] }>
  | Readonly<{ action: 'keep'; reason: 'keep-app' | 'attached' | 'parent-names-app' | 'none' }>;

/**
 * The one decision for whether a close stops or keeps the app, and why. A close without an app
 * closes the session app, the way `close <app>` does (#4684). A web session always dispatches,
 * with no app. A native session that never opened an app has nothing to close.
 */
export function decidePlatformClose(
  req: DaemonRequest,
  session: SessionState,
  parentNamesSessionApp: boolean,
): PlatformCloseDecision {
  if (req.positionals && req.positionals.length > 0) {
    return { action: 'close', positionals: req.positionals };
  }
  if (req.flags?.keepApp) return { action: 'keep', reason: 'keep-app' };
  if (isWebSession(session)) return { action: 'close', positionals: [] };
  // An attached app was running before the session bound it, so a bare close leaves it running.
  if (session.appProvenance === 'attached') return { action: 'keep', reason: 'attached' };
  // #5774: a verified live parent on this device still names this session's app, so a bare close
  // leaves it running for the parent's record, the way an attached app stays running.
  if (parentNamesSessionApp) return { action: 'keep', reason: 'parent-names-app' };
  return session.appBundleId
    ? { action: 'close', positionals: [session.appBundleId] }
    : { action: 'keep', reason: 'none' };
}
