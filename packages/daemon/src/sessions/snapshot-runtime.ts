import type { DaemonResponse } from '@agent-device/kernel/contracts';
import { stripAndroidSystemChromeProvenance } from '@agent-device/contracts/android-system-chrome';
import { copySnapshotClickabilityEvidence } from '@agent-device/contracts/capture';
import {
  SNAPSHOT_COMMAND_OPTION_KEYS,
  snapshotOptionsFromFlags,
} from '@agent-device/kernel/snapshot';
import type { RequestCaptureProof } from '../core/capture-disclosure.ts';
import { withTargetActivationDisclosure } from '../core/capture-disclosure.ts';
import { dispatchSnapshotRuntimeCommand } from './snapshot-command-runtime.ts';
import { captureSparseFallbackScreenshot } from '../execution/sparse-fallback-screenshot.ts';
import type { SnapshotRuntimeRouteParams } from '../core/snapshot-runtime-binding.ts';
import type { DaemonRequest } from '../core/daemon-request.ts';
import type { SessionState } from '../core/session-state.ts';

export async function dispatchSnapshotViaRuntime(
  params: SnapshotRuntimeRouteParams,
): Promise<DaemonResponse> {
  const captureProof: RequestCaptureProof = {};
  const response = await dispatchSnapshotRuntimeCommand({
    ...params,
    command: 'snapshot',
    execute: async ({
      runtime: agentRuntime,
      sessionName: resolvedSessionName,
      req: request,
      snapshotScope,
      keyboardEnterServed,
      keyboardDismissServed,
      getSession,
    }) => {
      const result = await agentRuntime.capture.snapshot({
        session: resolvedSessionName,
        ...snapshotOptionsFromFlags(request.flags, SNAPSHOT_COMMAND_OPTION_KEYS),
        // The session-resolved scope wins over the raw flag.
        scope: snapshotScope,
      });
      // This request's own capture, read here rather than off the stored snapshot: a snapshot that
      // failed before capturing must not inherit the previous command's repair (#2682).
      if (result.targetActivation) captureProof.targetActivation ??= result.targetActivation;
      const refsGeneration = publishedSnapshotGeneration(request, getSession());
      const publicNodes = stripAndroidSystemChromeProvenance(result.nodes);
      const publicResult = copySnapshotClickabilityEvidence(
        result,
        publicNodes === result.nodes ? result : { ...result, nodes: publicNodes },
      );
      const session = getSession();
      const fallbackScreenshot = await captureSparseFallbackScreenshot({
        createCommandSurface: params.createCommandSurface,
        req: request,
        session,
        sessionName: resolvedSessionName,
        logPath: params.logPath,
        sessionDir: params.sessionStore.resolveSessionDir(resolvedSessionName),
        verdict: result.snapshotQuality,
        inspectFacts: params.inspectFacts,
        platformServices: params.platformServices,
        bindDevice: params.bindDevice,
      });
      const published = copySnapshotClickabilityEvidence(
        publicResult,
        fallbackScreenshot
          ? {
              ...publicResult,
              fallbackScreenshotPath: fallbackScreenshot.path,
              artifacts: [fallbackScreenshot.artifact],
            }
          : publicResult,
      );
      const stamped = {
        ...published,
        ...(refsGeneration === undefined ? {} : { refsGeneration }),
        // Text-presentation facts: the text snapshot may fold the keyboard into a notice that names
        // `keyboard enter` (and on Android `keyboard dismiss`) only where the bound device serves
        // those routes. CLI `snapshot --json` strips them.
        ...(keyboardEnterServed ? { keyboardEnterServed: true as const } : {}),
        ...(keyboardDismissServed ? { keyboardDismissServed: true as const } : {}),
      };
      const data = copySnapshotClickabilityEvidence(published, stamped);
      return {
        data,
        record: {
          kind: 'snapshot',
          nodeCount: result.nodes.length,
          truncated: result.truncated,
        },
      };
    },
  });
  // Only this request's capture speaks here. The #2438 surface sentence already rides the capture's
  // own annotations, so re-deriving it from the stored snapshot would copy a sentence the response
  // already carries — and on a snapshot that failed before capturing, would credit it with a surface
  // it never observed (#2682).
  return withTargetActivationDisclosure(response, captureProof);
}

function publishedSnapshotGeneration(
  req: DaemonRequest,
  session: SessionState | undefined,
): number | undefined {
  return req.internal?.observationOnly === true ? undefined : session?.snapshotGeneration;
}
