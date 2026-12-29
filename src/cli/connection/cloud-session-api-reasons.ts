import type { ReasonTable } from '@agent-device/kernel/errors';

export const CLOUD_SESSION_API_REASONS = {
  // The app URL is not a valid HTTPS archive reference.
  appUrlFormat: { reason: 'cloud_invalid_app_url', commands: ['connect'] },
  // The cloud API or offering cannot preload an app from a URL.
  appSourceUnsupported: { reason: 'app_source_unsupported', commands: ['connect'] },
  // The cloud refused the app URL for the selected offering.
  invalidAppSource: { reason: 'invalid_app_source', commands: ['connect'] },
  // The cloud provider could not preload the app before the session started.
  appPreloadFailed: { reason: 'app_preload_failed', commands: ['connect'] },
  // The spend cap is not a positive decimal in micro-USD precision.
  budgetFormat: { reason: 'cloud_invalid_max_usd', commands: ['connect', 'build'] },
  // The cloud API has no route that can enforce a spend cap.
  budgetUnsupported: { reason: 'budget_cap_unsupported', commands: ['connect'] },
  // The requested spend cap cannot cover the cost to start the session or build.
  budgetExceeded: { reason: 'budget_exceeded', commands: ['connect', 'build'] },
  // The account balance cannot cover the cost to start the session or build.
  insufficientBalance: { reason: 'insufficient_balance', commands: ['connect', 'build'] },
  // The cloud service limits the account for a while, so it cannot start a session or build until the limit lifts.
  accountThrottled: { reason: 'account_throttled', commands: ['connect', 'build'] },
  // The account already runs its maximum number of cloud sessions.
  concurrencyLimit: { reason: 'concurrency_limit', commands: ['connect', 'build'] },
  // The account reached its spending cap.
  accountCapExceeded: { reason: 'account_cap_exceeded', commands: ['connect', 'build'] },
  // The API key reached its spending limit.
  keyBudgetExceeded: { reason: 'key_budget_exceeded', commands: ['connect', 'build'] },
  // The team member reached their spending limit.
  memberBudgetExceeded: { reason: 'member_budget_exceeded', commands: ['connect', 'build'] },
  // The sponsored budget the session or build would draw on is used up.
  sponsoredBudgetExceeded: { reason: 'sponsored_budget_exceeded', commands: ['connect', 'build'] },
  // The cloud reported an account blocker this client does not know; details.blockers names it.
  unknownBlocker: { reason: 'unknown_blocker', commands: ['connect'] },
  // The cloud service rate limited session starts for longer than the connect budget allows.
  rateLimited: { reason: 'rate_limited', commands: ['connect'] },
  // The cloud session uses an attachment transport this CLI cannot drive.
  transportUnsupported: { reason: 'cloud_transport_unsupported', commands: ['connect'] },
  // The cloud API returned an invalid session response.
  invalidSession: { reason: 'cloud_session_invalid', commands: ['connect'] },
  // A busy device or a provider outage can prevent a booking. A refused booking starts no session. A failed renewal leaves an established session running. A first connection that fails during renewal rolls back the new session.
  vendorUnavailable: { reason: 'vendor_unavailable', commands: ['connect'] },
  // The cloud service refuses this agent-device version for the request; upgrade agent-device and retry.
  clientUpgradeRequired: { reason: 'client_upgrade_required', commands: ['connect'] },
  // The hosted broker could not find the session for the current credential.
  sessionNotFound: { reason: 'cloud_session_not_found', commands: ['disconnect', 'connect'] },
} as const satisfies ReasonTable<'cloud sessions'>;
