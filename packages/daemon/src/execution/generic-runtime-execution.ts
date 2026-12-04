import type { ReasonTable } from '@agent-device/kernel/errors';
import type { ResolvedGenericExecution } from '../core/generic-leaf-execution.ts';
import { resolveBoundFocusRuntime } from './focus-runtime.ts';
import { resolveBoundScrollRuntime } from './scroll-runtime.ts';
import type { ScreenshotRuntimeBindings } from './screenshot-runtime-binding.ts';
import type { CreateDaemonCommandSurface } from '@agent-device/contracts/daemon-command-surface';
import type { DaemonCommandContext } from '../core/context.ts';
import type { DaemonRequest } from '../core/daemon-request.ts';
import type { SessionState } from '../core/session-state.ts';
import { resolveBoundViewportRuntime } from './viewport-runtime.ts';
import { resolveBoundBackRuntime } from './back-runtime.ts';
import {
  isSystemButtonRouteCommand,
  resolveBoundSystemButtonRuntime,
} from './system-button-runtime.ts';
import { resolveBoundOrientationRuntime } from './orientation-runtime.ts';
import { resolveBoundFoldRuntime } from './fold-runtime.ts';
import { resolveBoundTvRemoteRuntime } from './tv-remote-runtime.ts';
import { errorResponse } from '@agent-device/kernel/contracts';

const GENERIC_ROUTE_REASONS = {
  // The command reached the generic route, which has no runtime execution for it.
  runtimeMissing: { reason: 'generic-route-runtime-missing' },
} as const satisfies ReasonTable<'daemon runtime'>;

/**
 * The generic route's runtime-owned leaves (ADR 0019). Each one admits its own exact owner facts
 * and binds once here, before the dispatcher runs, so the dispatcher itself never learns a command
 * name.
 *
 * Every generic-route descriptor is now runtime-owned (R58 retired the last legacy dispatcher), so
 * this is total over that route rather than a partial table with a legacy fallback behind it —
 * `generic-route-runtime-completeness.test.ts` derives the denominator from the registry and fails
 * if a descriptor joins the route without an arm here. The `default` therefore reports a routing
 * gap; it is not a second execution path.
 */
export async function resolveGenericRuntimeExecution(
  params: Readonly<{
    req: DaemonRequest;
    session: SessionState;
    context: DaemonCommandContext;
    createCommandSurface: CreateDaemonCommandSurface;
    /** The runtime host's working directory: the fallback base for a client-typed output path. */
    hostCwd: string;
    /**
     * This session's artifact directory. Only the screenshot leaf reads it: the stable base
     * for a capture that names no destination. The other leaves ignore it.
     */
    sessionDir?: string;
  }> &
    ScreenshotRuntimeBindings,
): Promise<ResolvedGenericExecution> {
  if (isSystemButtonRouteCommand(params.req.command)) {
    return await resolveBoundSystemButtonRuntime(params.req.command, {
      device: params.session.device,
      // Only `hardware-button` and `lock-screen` read these; their resolvers own the arity refusal.
      positionals: params.req.positionals,
      inspectFacts: params.inspectFacts,
      platformServices: params.platformServices,
      bindDevice: params.bindDevice,
    });
  }
  switch (params.req.command) {
    case 'screenshot': {
      // This branch alone owns an in-process command surface and the interaction implementations
      // beneath it, so its module is deferred out of the daemon's startup closure.
      const { resolveScreenshotGenericExecution } = await import('./screenshot-runtime.ts');
      return await resolveScreenshotGenericExecution(params);
    }
    case 'focus':
      return await resolveBoundFocusRuntime({
        device: params.session.device,
        positionals: params.req.positionals ?? [],
        inspectFacts: params.inspectFacts,
        platformServices: params.platformServices,
        bindDevice: params.bindDevice,
      });
    case 'scroll':
      return await resolveBoundScrollRuntime({
        device: params.session.device,
        positionals: params.req.positionals ?? [],
        context: params.context,
        // The scroll's own observation is decided here rather than in its execution closure: this is
        // the last moment the session's stored tree is still the newest observation, before the
        // dispatcher's ADR 0014 side-effect seam.
        session: params.session,
        flags: params.req.flags,
        inspectFacts: params.inspectFacts,
        platformServices: params.platformServices,
        bindDevice: params.bindDevice,
      });
    case 'viewport':
      return await resolveBoundViewportRuntime({
        device: params.session.device,
        positionals: params.req.positionals ?? [],
        inspectFacts: params.inspectFacts,
        platformServices: params.platformServices,
        bindDevice: params.bindDevice,
      });
    case 'back':
      return await resolveBoundBackRuntime({
        device: params.session.device,
        inspectFacts: params.inspectFacts,
        platformServices: params.platformServices,
        bindDevice: params.bindDevice,
      });
    case 'orientation':
      return await resolveBoundOrientationRuntime({
        device: params.session.device,
        positionals: params.req.positionals ?? [],
        inspectFacts: params.inspectFacts,
        platformServices: params.platformServices,
        bindDevice: params.bindDevice,
      });
    case 'fold':
      return await resolveBoundFoldRuntime({
        keyframes: params.req.flags?.keyframes,
        device: params.session.device,
        positionals: params.req.positionals ?? [],
        inspectFacts: params.inspectFacts,
        platformServices: params.platformServices,
        bindDevice: params.bindDevice,
      });
    case 'telephony': {
      // Deferred to keep the daemon's eager closure within scripts/__tests__/eager-closure-budgets.ts.
      const { resolveBoundTelephonyRuntime } = await import('./telephony-runtime.ts');
      return await resolveBoundTelephonyRuntime({
        device: params.session.device,
        positionals: params.req.positionals ?? [],
        inspectFacts: params.inspectFacts,
        platformServices: params.platformServices,
        bindDevice: params.bindDevice,
      });
    }
    case 'tv-remote':
      return await resolveBoundTvRemoteRuntime({
        device: params.session.device,
        positionals: params.req.positionals ?? [],
        durationMs: params.req.flags?.durationMs,
        inspectFacts: params.inspectFacts,
        platformServices: params.platformServices,
        bindDevice: params.bindDevice,
      });
    default:
      return {
        ok: false,
        response: errorResponse(
          'COMMAND_FAILED',
          `${params.req.command} has no runtime execution on the generic route`,
          { reason: GENERIC_ROUTE_REASONS.runtimeMissing.reason },
        ),
      };
  }
}
