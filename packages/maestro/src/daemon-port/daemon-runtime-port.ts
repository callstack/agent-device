import {
  createMaestroRuntimePort,
  maestroTestFailure,
  MAESTRO_RUNTIME_ADAPTER_POLICY,
  resolveMaestroScrollableGesture,
  type MaestroRuntimeMetrics,
  type MaestroRuntimeOperationContext,
  type MaestroRuntimeOperations,
  type MaestroRuntimePort,
} from '@agent-device/maestro';
import { AppError } from '@agent-device/kernel/errors';
import { stripUndefined } from '@agent-device/kernel/record';
import { executeRunScriptFile } from './run-script-execution.ts';
import { captureMaestroComparisonScreenshot } from './maestro-comparison-screenshot.ts';
import { waitForMaestroAnimationToEnd } from './wait-for-animation-to-end.ts';
import {
  observeTypedMaestroCondition,
  scrollUntilTypedMaestroTarget,
  waitForTypedSnapshotStability,
  type StableMaestroSnapshot,
  type MaestroSnapshotSource,
} from './daemon-runtime-port-observation.ts';
import { createDaemonMaestroSnapshotSource } from './daemon-runtime-port-snapshot-source.ts';
import {
  artifactPathsFromData,
  invokeMaestroPublicOperation,
  launchArgumentValues,
  observationFromMatch,
  resolveScriptPath,
  stringifyEnvironment,
  type CreateDaemonMaestroRuntimeOperationsOptions,
} from './daemon-runtime-port-support.ts';
import {
  mapMaestroSetPermissions,
  type MaestroPermissionMutation,
  type MaestroPublicOperation,
} from './daemon-runtime-public-operation.ts';
import {
  clickMaestroTargetPoint,
  resolveDaemonMaestroTarget,
  tapTargetAndSettle,
} from './daemon-runtime-tap.ts';

export type { CreateDaemonMaestroRuntimeOperationsOptions } from './daemon-runtime-port-support.ts';
export type {
  MaestroDaemonDispatchOptions,
  MaestroDaemonOperationRequest,
} from './daemon-runtime-public-operation.ts';

function describePermissionMutation(mutation: MaestroPermissionMutation): string {
  return `${mutation.state} ${mutation.permission}${mutation.mode ? ` ${mutation.mode}` : ''}`;
}

function createDaemonMaestroRuntimeParts(options: CreateDaemonMaestroRuntimeOperationsOptions): {
  operations: MaestroRuntimeOperations;
  snapshots: MaestroSnapshotSource;
  readMetrics: () => MaestroRuntimeMetrics;
  recordSettle: (stable: StableMaestroSnapshot) => void;
} {
  const snapshots = createDaemonMaestroSnapshotSource(options);
  const metrics: Omit<MaestroRuntimeMetrics, 'hierarchyCaptures'> = {
    screenshotCaptures: 0,
    tapRetries: 0,
    settleLatches: 0,
    settleTimeouts: 0,
  };
  const recordSettle = (stable: StableMaestroSnapshot) => {
    if (stable.settled) metrics.settleLatches += 1;
    else metrics.settleTimeouts += 1;
  };
  const platform = options.platform;
  const invoke = <Operation extends MaestroPublicOperation>(operation: Operation) => {
    if (operation.kind === 'screenshot') metrics.screenshotCaptures += 1;
    return invokeMaestroPublicOperation(options, operation);
  };
  const withMutation = async <T>(
    mutation: () => Promise<T>,
    context: MaestroRuntimeOperationContext,
    stability: 'none' | 'deferred' = 'none',
  ): Promise<T> => {
    snapshots.invalidate(context.generation);
    try {
      return await mutation();
    } finally {
      if (stability === 'deferred') snapshots.requireStability(context.generation);
    }
  };
  const invokeMutation = async (
    operation: MaestroPublicOperation,
    context: MaestroRuntimeOperationContext,
    stability: 'none' | 'deferred' = 'none',
  ) => await withMutation(() => invoke(operation), context, stability);
  const applyPermissionMutations = async (
    appId: string | undefined,
    mutations: ReadonlyArray<MaestroPermissionMutation>,
    context: MaestroRuntimeOperationContext,
  ): Promise<void> => {
    const applied: string[] = [];
    for (const mutation of mutations) {
      try {
        await invokeMutation(
          {
            kind: 'settingsPermission',
            ...(appId ? { appId } : {}),
            state: mutation.state,
            permission: mutation.permission,
            ...(mutation.mode ? { mode: mutation.mode } : {}),
          },
          context,
        );
      } catch (error) {
        if (error instanceof AppError) {
          throw new AppError(error.code, error.message, {
            ...error.details,
            appliedPermissionMutations: applied,
            failedPermissionMutation: describePermissionMutation(mutation),
          });
        }
        throw error;
      }
      applied.push(describePermissionMutation(mutation));
    }
  };
  const inputTextDelayMs =
    platform === 'android'
      ? MAESTRO_RUNTIME_ADAPTER_POLICY.androidInputTextCharacterDelayMs
      : undefined;
  const typeTextAndSettle = async (
    text: string,
    context: MaestroRuntimeOperationContext,
    delayMs?: number,
  ): Promise<void> => {
    options.registerSensitiveValue(text);
    await invokeMutation(
      { kind: 'typeText', text, ...(delayMs === undefined ? {} : { delayMs }) },
      context,
    );
    const stable = await waitForTypedSnapshotStability({
      timeoutMs: MAESTRO_RUNTIME_ADAPTER_POLICY.settleTimeoutMs,
      context,
      snapshot: snapshots.capture,
      dependencies: options.dependencies,
    });
    recordSettle(stable);
    snapshots.prime(context.generation, stable.snapshot);
  };

  const operations: MaestroRuntimeOperations = {
    platform,
    resolveTarget: async (input, context) =>
      await resolveDaemonMaestroTarget({ input, context, snapshots, options }),
    observe: async (input, context) =>
      await observeTypedMaestroCondition({
        condition: input.condition,
        timeoutMs: input.timeoutMs,
        context,
        snapshot: snapshots.capture,
        dependencies: options.dependencies,
        platform,
      }),
    resolveGestureViewport: async () => await invoke({ kind: 'gestureViewport' }),

    launchApp: async (input, context) => {
      const appId = input.appId ?? context.appId;
      const launchArgs = [
        ...launchArgumentValues(input.arguments, platform),
        ...launchArgumentValues(input.launchArguments, platform),
      ];
      const clearState = input.clearState === true;
      const relaunch = !clearState && input.stopApp !== false;
      // The permission map is validated before any request, so a rejected map
      // launches nothing whatever the capability read below answers.
      const mutations = input.permissions ? mapMaestroSetPermissions(input.permissions) : undefined;
      // Only a launch carrying arguments reaches the owner's launch-argument
      // capability. The read is side-effect free and precedes every mutation,
      // so a refused launch clears no state, grants no permission, and opens
      // nothing; an accepted launch keeps the order clearing, permissions,
      // launch, so startup code observes the requested state (#5733). The
      // launch's own target and flags name the device the reader resolves.
      if (launchArgs.length > 0 && options.readLaunchArgumentRefusal) {
        const refusal = await options.readLaunchArgumentRefusal({
          target: appId,
          flags: options.flags,
        });
        if (refusal) {
          throw new AppError(
            'UNSUPPORTED_OPERATION',
            'Maestro launch arguments are not supported on this device.',
            {
              reason: refusal.reason,
              ...(refusal.hint === undefined ? {} : { hint: refusal.hint }),
            },
          );
        }
      }
      // launchApp.permissions applies after state clearing but before launch,
      // so startup code observes the requested state. The split mirrors open
      // --clearAppState (clear-app-state, then open without it); one nuance does
      // not carry over: that flag also folds a runtime launch URL into the open on
      // iOS, which Maestro flows never set, so the split is equivalent here.
      if (mutations) {
        if (clearState) {
          await invokeMutation({ kind: 'clearState', ...(appId ? { appId } : {}) }, context);
        }
        await applyPermissionMutations(appId, mutations, context);
      }
      await invokeMutation(
        {
          kind: 'launchApp',
          ...(appId ? { appId } : {}),
          relaunch,
          clearState: clearState && !mutations,
          launchArgs,
        },
        context,
        'deferred',
      );
    },
    stopApp: async (input, context) => {
      const appId = input.appId ?? context.appId;
      await invokeMutation({ kind: 'stopApp', ...(appId ? { appId } : {}) }, context);
    },
    killApp: async (input, context) => {
      const appId = input.appId ?? context.appId;
      await invokeMutation({ kind: 'killApp', ...(appId ? { appId } : {}) }, context);
    },
    setPermissions: async (input, context) => {
      await applyPermissionMutations(
        input.appId ?? context.appId,
        mapMaestroSetPermissions(input.permissions),
        context,
      );
    },
    clearState: async (input, context) => {
      const appId = input.appId ?? context.appId;
      await invokeMutation({ kind: 'clearState', ...(appId ? { appId } : {}) }, context);
    },
    openLink: async (input, context) => {
      await invokeMutation(
        {
          kind: 'openLink',
          ...(context.appId ? { appId: context.appId } : {}),
          link: input.link,
          prewarmRunner: platform === 'ios',
        },
        context,
        'deferred',
      );
    },

    tapOn: async (input, context) =>
      await tapTargetAndSettle(options, snapshots, metrics, input.target, context, {
        click: {
          count: input.repeat,
          intervalMs: input.delay,
        },
        retryIfNoChange: input.retryTapIfNoChange === true,
      }),
    doubleTapOn: async (input, context) => {
      await withMutation(
        () =>
          clickMaestroTargetPoint(
            options,
            input.target.point,
            stripUndefined({
              doubleTap: true,
              intervalMs: input.delay,
            }),
          ),
        context,
        'deferred',
      );
    },
    longPressOn: async (input, context) => {
      await withMutation(
        () =>
          clickMaestroTargetPoint(options, input.target.point, {
            holdMs: MAESTRO_RUNTIME_ADAPTER_POLICY.longPressDurationMs,
          }),
        context,
        'deferred',
      );
    },
    gesture: async (input, context) => {
      const data = await invokeMutation(
        {
          kind: 'swipe',
          gesture: input,
          ...(context.gestureViewport ? { viewport: context.gestureViewport } : {}),
        },
        context,
        'deferred',
      );
      return data ? { data } : undefined;
    },
    inputText: async (input, context) =>
      await typeTextAndSettle(input.text, context, inputTextDelayMs),
    eraseText: async (input, context) =>
      await typeTextAndSettle(
        '\b'.repeat(
          input.charactersToErase ?? MAESTRO_RUNTIME_ADAPTER_POLICY.eraseTextMaxCharacters,
        ),
        context,
      ),
    scroll: async (input, context) => {
      await invokeMutation({ kind: 'scroll', direction: input.direction }, context, 'deferred');
    },
    scrollUntilVisible: async (input, context) => {
      const match = await scrollUntilTypedMaestroTarget({
        selector: input.selector,
        direction: input.direction,
        timeoutMs: input.timeoutMs,
        context,
        snapshot: snapshots.capture,
        dependencies: options.dependencies,
        platform,
        scroll: async (remainingMs, snapshot) => {
          const gesture = resolveMaestroScrollableGesture(
            snapshot,
            input.selector,
            input.direction,
            input.durationMs,
            platform,
          );
          if (gesture)
            await options.assertSnapshotScreenOrigin(snapshot.nodes, 'Maestro scroll target');
          await invokeMutation(
            gesture
              ? { kind: 'swipe', ...gesture }
              : {
                  kind: 'scroll',
                  direction: input.direction,
                  durationMs: input.durationMs,
                },
            context,
          );
          const stable = await waitForTypedSnapshotStability({
            timeoutMs: Math.min(MAESTRO_RUNTIME_ADAPTER_POLICY.settleTimeoutMs, remainingMs),
            context,
            snapshot: snapshots.capture,
            dependencies: options.dependencies,
          });
          return stable.snapshot;
        },
      });
      if (match.visiblePercentage !== MAESTRO_RUNTIME_ADAPTER_POLICY.scrollUntilVisiblePercentage) {
        throw maestroTestFailure('Maestro scrollUntilVisible target did not become visible.', {
          selector: input.selector,
          timeoutMs: input.timeoutMs,
        });
      }
      return {
        observation: snapshots.bindObservation(observationFromMatch(input.selector, match)),
      };
    },
    pressKey: async (input, context) => {
      await invokeMutation({ kind: 'pressKey', key: input.key }, context, 'deferred');
    },
    back: async (_input, context) => {
      await invokeMutation({ kind: 'pressKey', key: 'back' }, context, 'deferred');
    },
    hideKeyboard: async (_input, context) => {
      await invokeMutation({ kind: 'pressKey', key: 'dismiss' }, context, 'deferred');
    },
    waitForAnimationToEnd: async (input, context) => {
      const visualStabilityReached = await waitForMaestroAnimationToEnd({
        emitDiagnostic: options.emitDiagnostic,
        timeoutMs: input.timeoutMs ?? MAESTRO_RUNTIME_ADAPTER_POLICY.animationWaitTimeoutMs,
        now: options.dependencies.now,
        signal: context.signal,
        capture: async (screenshotPath) => {
          metrics.screenshotCaptures += 1;
          await captureMaestroComparisonScreenshot(options, screenshotPath);
        },
      });
      return { visualStabilityReached };
    },
    takeScreenshot: async (input) => ({
      artifactPaths: artifactPathsFromData(await invoke({ kind: 'screenshot', path: input.path })),
    }),
    runScript: async (input, context) => ({
      outputEnv: await executeRunScriptFile(
        {
          scriptPath: resolveScriptPath(input.file, context, options.sourcePath),
          publicNetworkOnly: options.publicNetworkOnly,
          env: {
            ...context.env,
            ...(input.env ? stringifyEnvironment(input.env) : {}),
          },
          signal: context.signal,
        },
        options.host,
        options.runCommand,
      ),
    }),
  };
  return {
    operations,
    snapshots,
    readMetrics: () => ({ ...snapshots.readMetrics(), ...metrics }),
    recordSettle,
  };
}

export function createDaemonMaestroRuntimePort(
  options: CreateDaemonMaestroRuntimeOperationsOptions,
): MaestroRuntimePort {
  const { operations, snapshots, readMetrics, recordSettle } =
    createDaemonMaestroRuntimeParts(options);
  return createMaestroRuntimePort(operations, {
    beforeExecute: async ({ context, requiresSettledPredecessor }) => {
      if (requiresSettledPredecessor) {
        const stable = await snapshots.settlePending(context);
        if (stable) recordSettle(stable);
      }
    },
    afterExecute: ({ context, visualStabilityReached }) => {
      if (visualStabilityReached) {
        snapshots.consumeStabilityFromVisualWait(context);
      }
    },
    bindObservation: snapshots.bindObservation,
    readMetrics,
  });
}
