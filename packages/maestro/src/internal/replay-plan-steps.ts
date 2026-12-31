import { createMaestroExecutionContext, type MaestroExecutionContext } from './engine-context.ts';
import { stripUndefined } from './shared.ts';
import {
  assertIncludePathAvailable,
  checkpointMaestroCancellation,
  readIncludedProgram,
  registerIncludedProgramPaths,
  sourcePathKey,
} from './engine-flow.ts';
import { tryEvaluateMaestroBooleanExpression } from './engine-expression.ts';
import type { MaestroRuntimeCommand } from './engine-types.ts';
import type {
  MaestroCommand,
  MaestroPlatform,
  MaestroProgram,
  MaestroRunFlowCommand,
  MaestroRunFlowCondition,
} from './program-ir.ts';
import { parseMaestroProgram } from './program-ir-parser.ts';
import { resolveMaestroIncludePath } from './program-loader.ts';
import type {
  MaestroReplayPlanCommandStep,
  MaestroReplayPlanOpaqueStep,
  MaestroReplayPlanOptions,
  MaestroReplayPlanScope,
  MaestroReplayPlanStep,
} from './replay-plan-types.ts';

type BuildState = {
  readonly options: MaestroReplayPlanOptions;
  readonly context: MaestroExecutionContext;
  readonly activeIncludePaths: Set<string>;
  staticallyExecutedControls: number;
  staticallySkippedControls: number;
};

type StaticRunFlowDecision = 'omit' | 'flatten' | 'opaque';

export type MaestroReplayPlanCompilationResult = {
  readonly steps: readonly MaestroReplayPlanStep[];
  readonly staticallyExecutedControls: number;
  readonly staticallySkippedControls: number;
};

export async function compileMaestroReplayPlanSteps(
  program: MaestroProgram,
  options: MaestroReplayPlanOptions,
): Promise<MaestroReplayPlanCompilationResult> {
  checkpointMaestroCancellation(options.signal);
  const rootPath = sourcePathKey(program.source.path);
  const state: BuildState = {
    options,
    context: createMaestroExecutionContext(options.defaults, options.env),
    activeIncludePaths: new Set(rootPath === undefined ? [] : [rootPath]),
    staticallyExecutedControls: 0,
    staticallySkippedControls: 0,
  };
  const steps = await compileProgram(program, [], undefined, program.source.path, state);
  return {
    steps,
    staticallyExecutedControls: state.staticallyExecutedControls,
    staticallySkippedControls: state.staticallySkippedControls,
  };
}

async function compileProgram(
  program: MaestroProgram,
  inheritedScopes: readonly MaestroReplayPlanScope[],
  inheritedAppId: string | undefined,
  fallbackSourcePath: string | undefined,
  state: BuildState,
): Promise<MaestroReplayPlanStep[]> {
  checkpointMaestroCancellation(state.options.signal);
  const scopes = appendScope(inheritedScopes, program.config.env);
  const appId = program.config.appId ?? inheritedAppId;
  const leave = state.context.enter(program.config.env);
  try {
    const commands = [
      ...(program.config.onFlowStart ?? []),
      ...program.commands,
      ...(program.config.onFlowComplete ?? []),
    ];
    const steps: MaestroReplayPlanStep[] = [];
    for (const command of commands) {
      steps.push(
        ...(await compileCommand(
          command,
          scopes,
          appId,
          program.source.path ?? fallbackSourcePath,
          state,
        )),
      );
    }
    return steps;
  } finally {
    leave();
  }
}

async function compileCommands(
  commands: readonly MaestroCommand[],
  scopes: readonly MaestroReplayPlanScope[],
  appId: string | undefined,
  fallbackSourcePath: string | undefined,
  state: BuildState,
): Promise<MaestroReplayPlanStep[]> {
  const steps: MaestroReplayPlanStep[] = [];
  for (const command of commands) {
    steps.push(...(await compileCommand(command, scopes, appId, fallbackSourcePath, state)));
  }
  return steps;
}

async function compileCommand(
  command: MaestroCommand,
  scopes: readonly MaestroReplayPlanScope[],
  appId: string | undefined,
  fallbackSourcePath: string | undefined,
  state: BuildState,
): Promise<MaestroReplayPlanStep[]> {
  checkpointMaestroCancellation(state.options.signal);
  const plannedCommand = withFallbackSource(command, fallbackSourcePath);
  switch (plannedCommand.kind) {
    case 'runFlow': {
      const decision = staticRunFlowDecision(
        plannedCommand.when,
        state.context,
        state.options.platform,
      );
      if (decision === 'omit') {
        state.staticallySkippedControls += 1;
        return [];
      }
      const body = await compileRunFlowBody(
        plannedCommand,
        scopes,
        appId,
        fallbackSourcePath,
        state,
      );
      if (decision === 'flatten') {
        state.staticallyExecutedControls += 1;
        return markFlattenedFlowEnd(body);
      }
      return [opaqueStep(plannedCommand, scopes, appId, body)];
    }
    case 'repeat': {
      const body = await compileCommands(
        plannedCommand.commands,
        scopes,
        appId,
        fallbackSourcePath,
        state,
      );
      return [opaqueStep(plannedCommand, scopes, appId, body)];
    }
    case 'retry': {
      const body = await compileCommands(
        plannedCommand.commands,
        scopes,
        appId,
        fallbackSourcePath,
        state,
      );
      return [opaqueStep(plannedCommand, scopes, appId, body)];
    }
    default:
      return [commandStep(plannedCommand, scopes, appId)];
  }
}

async function compileRunFlowBody(
  command: MaestroRunFlowCommand,
  scopes: readonly MaestroReplayPlanScope[],
  appId: string | undefined,
  fallbackSourcePath: string | undefined,
  state: BuildState,
): Promise<MaestroReplayPlanStep[]> {
  const resolvedCommand = resolveRunFlowInclude(command, state.context);
  const requestedPath = assertIncludePathAvailable(
    resolvedCommand,
    state.activeIncludePaths,
    state.options.baseDir,
  );
  const program = await readIncludedProgram(resolvedCommand, state.options);
  checkpointMaestroCancellation(state.options.signal);
  const includedPaths = registerIncludedProgramPaths(
    resolvedCommand,
    program,
    requestedPath,
    state.activeIncludePaths,
  );
  const nextScopes = appendScope(scopes, command.env);
  const leave = state.context.enter(command.env);
  try {
    return await compileProgram(
      program,
      nextScopes,
      appId,
      program.source.path ?? command.source.path ?? fallbackSourcePath,
      state,
    );
  } finally {
    leave();
    includedPaths.forEach((value) => state.activeIncludePaths.delete(value));
  }
}

function staticRunFlowDecision(
  condition: MaestroRunFlowCondition | undefined,
  context: MaestroExecutionContext,
  platform: MaestroPlatform | undefined,
): StaticRunFlowDecision {
  if (!condition) return 'flatten';
  if (condition.platform !== undefined && condition.platform !== platform) {
    return 'omit';
  }
  const booleanDecision = staticBooleanConditionDecision(condition.true, context, platform);
  if (booleanDecision) return booleanDecision;
  if (condition.visible || condition.notVisible) return 'opaque';
  return 'flatten';
}

function staticBooleanConditionDecision(
  condition: boolean | string | undefined,
  context: MaestroExecutionContext,
  platform: MaestroPlatform | undefined,
): Extract<StaticRunFlowDecision, 'omit' | 'opaque'> | undefined {
  if (condition === false) return 'omit';
  if (typeof condition !== 'string') return undefined;
  const resolved = context.resolveDeferred(condition);
  if (hasUnresolvedVariable(resolved)) return 'opaque';
  const decision = tryEvaluateMaestroBooleanExpression(resolved, platform);
  if (decision === undefined) return 'opaque';
  return decision ? undefined : 'omit';
}

/** Keeps the end of a flattened flow, because a flow with an interaction is one itself. */
function markFlattenedFlowEnd(body: readonly MaestroReplayPlanStep[]): MaestroReplayPlanStep[] {
  const last = body.at(-1);
  if (!last) return [];
  const endsFlowsOfLength = [...(last.endsFlowsOfLength ?? []), body.length];
  return [...body.slice(0, -1), { ...last, endsFlowsOfLength }];
}

function resolveRunFlowInclude(
  command: MaestroRunFlowCommand,
  context: MaestroExecutionContext,
): MaestroRunFlowCommand {
  if (command.include.kind !== 'file') return command;
  return {
    ...command,
    include: { ...command.include, path: context.resolve(command.include.path) },
  };
}

function hasUnresolvedVariable(value: string): boolean {
  return /\$\{[A-Za-z_][A-Za-z0-9_.]*\}/.test(value);
}

function commandStep(
  command: MaestroRuntimeCommand,
  scopes: readonly MaestroReplayPlanScope[],
  appId: string | undefined,
): MaestroReplayPlanCommandStep {
  return stripUndefined({
    kind: 'command' as const,
    command,
    source: command.source,
    scopes,
    appId,
  });
}

function opaqueStep(
  command: Extract<MaestroCommand, { kind: 'runFlow' | 'repeat' | 'retry' }>,
  scopes: readonly MaestroReplayPlanScope[],
  appId: string | undefined,
  body: readonly MaestroReplayPlanStep[],
): MaestroReplayPlanOpaqueStep {
  return stripUndefined({
    kind: 'opaque' as const,
    command: opaqueControlCommand(command),
    source: command.source,
    scopes,
    body,
    appId,
  });
}

function opaqueControlCommand(
  command: Extract<MaestroCommand, { kind: 'runFlow' | 'repeat' | 'retry' }>,
): MaestroReplayPlanOpaqueStep['command'] {
  switch (command.kind) {
    case 'runFlow':
      return stripUndefined({
        kind: command.kind,
        source: command.source,
        when: command.when,
        label: command.label,
        ...(command.include.kind === 'file' ? { includePath: command.include.path } : {}),
      });
    case 'repeat':
      return stripUndefined({
        kind: command.kind,
        source: command.source,
        times: command.times,
        while: command.while,
      });
    case 'retry':
      return stripUndefined({
        kind: command.kind,
        source: command.source,
        maxRetries: command.maxRetries,
      });
  }
}

function appendScope(
  scopes: readonly MaestroReplayPlanScope[],
  scope: Record<string, string | number | boolean> | undefined,
): readonly MaestroReplayPlanScope[] {
  return scope === undefined ? scopes : [...scopes, scope];
}

function withFallbackSource<T extends MaestroCommand>(
  command: T,
  fallbackSourcePath: string | undefined,
): T {
  if (command.source.path || !fallbackSourcePath) return command;
  return { ...command, source: { ...command.source, path: fallbackSourcePath } } as T;
}

/** What a device-need inspection knows of the request before it runs. */
export type MaestroDeviceNeedOptions = Readonly<{
  /** The platform the request selects. Without one, a platform-conditioned branch may run. */
  platform: MaestroPlatform | undefined;
  /** A bundled flow file by resolved path, or `undefined` when the request did not carry it. */
  readSource: ((resolvedPath: string) => string | undefined) | undefined;
}>;

type DeviceNeedState = Readonly<{
  options: MaestroDeviceNeedOptions;
  /** An empty context: only literals resolve, so the static decision sees nothing overridable. */
  literals: MaestroExecutionContext;
  activeIncludePaths: Set<string>;
}>;

type ContainerCommandKind = 'runFlow' | 'repeat' | 'retry';

/** Keyed by every step kind that holds no nested commands, so a new kind must declare its need. */
const STEP_NEEDS_DEVICE = {
  evalScript: false,
  runScript: false,
  assertTrue: false,
  launchApp: true,
  tapOn: true,
  doubleTapOn: true,
  longPressOn: true,
  swipe: true,
  inputText: true,
  eraseText: true,
  openLink: true,
  assertVisible: true,
  assertNotVisible: true,
  extendedWaitUntil: true,
  takeScreenshot: true,
  scroll: true,
  scrollUntilVisible: true,
  hideKeyboard: true,
  pressKey: true,
  back: true,
  waitForAnimationToEnd: true,
  stopApp: true,
  killApp: true,
  setPermissions: true,
  clearState: true,
} as const satisfies Record<Exclude<MaestroCommand['kind'], ContainerCommandKind>, boolean>;

/**
 * Whether a run of the program can reach a device. It walks what the compiler plans: a `runFlow`
 * that the selected platform or a literal condition omits is skipped, and an include is read from
 * the request's bundled flows. An include that cannot be resolved, read, or parsed counts as a
 * device step.
 *
 * No variable resolves here: request env and runtime defaults override flow env, so a condition
 * or include path with a variable reference is left to the run and its body counts.
 */
export function maestroProgramNeedsDevice(
  program: MaestroProgram,
  options: MaestroDeviceNeedOptions,
): boolean {
  const rootPath = sourcePathKey(program.source.path);
  return programNeedsDevice(program, program.source.path, {
    options,
    literals: createMaestroExecutionContext(),
    activeIncludePaths: new Set(rootPath === undefined ? [] : [rootPath]),
  });
}

function programNeedsDevice(
  program: MaestroProgram,
  fallbackSourcePath: string | undefined,
  state: DeviceNeedState,
): boolean {
  const sourcePath = program.source.path ?? fallbackSourcePath;
  return [
    ...(program.config.onFlowStart ?? []),
    ...program.commands,
    ...(program.config.onFlowComplete ?? []),
  ].some((command) => commandNeedsDevice(command, sourcePath, state));
}

function commandNeedsDevice(
  command: MaestroCommand,
  sourcePath: string | undefined,
  state: DeviceNeedState,
): boolean {
  switch (command.kind) {
    case 'runFlow':
      return runFlowNeedsDevice(command, sourcePath, state);
    case 'repeat':
      return (
        observesScreen(command.while) ||
        command.commands.some((nested) => commandNeedsDevice(nested, sourcePath, state))
      );
    case 'retry':
      return command.commands.some((nested) => commandNeedsDevice(nested, sourcePath, state));
    default:
      return STEP_NEEDS_DEVICE[command.kind];
  }
}

function runFlowNeedsDevice(
  command: MaestroRunFlowCommand,
  sourcePath: string | undefined,
  state: DeviceNeedState,
): boolean {
  const { platform } = state.options;
  // The expression evaluator reads an unknown platform as a mismatch, so only a known platform
  // may omit a branch.
  const decision =
    platform === undefined
      ? command.when
        ? 'opaque'
        : 'flatten'
      : staticRunFlowDecision(command.when, state.literals, platform);
  if (decision === 'omit') return false;
  if (decision === 'opaque' && observesScreen(command.when)) return true;
  if (command.include.kind === 'commands') {
    return command.include.commands.some((nested) => commandNeedsDevice(nested, sourcePath, state));
  }
  return includeNeedsDevice(command, command.include.path, sourcePath, state);
}

function includeNeedsDevice(
  command: MaestroRunFlowCommand,
  includePath: string,
  sourcePath: string | undefined,
  state: DeviceNeedState,
): boolean {
  if (includePath.includes('${')) return true;
  const parentPath = command.source.path ?? sourcePath;
  const resolvedPath = resolveMaestroIncludePath(includePath, parentPath, parentPath ?? '.');
  if (state.activeIncludePaths.has(resolvedPath)) return true;
  const source = state.options.readSource?.(resolvedPath);
  if (source === undefined) return true;
  let program: MaestroProgram;
  try {
    program = parseMaestroProgram(source, { sourcePath: resolvedPath });
  } catch {
    return true;
  }
  state.activeIncludePaths.add(resolvedPath);
  try {
    return programNeedsDevice(program, resolvedPath, state);
  } finally {
    state.activeIncludePaths.delete(resolvedPath);
  }
}

/** A visibility condition observes the screen; a platform or value condition does not. */
function observesScreen(condition: MaestroRunFlowCondition | undefined): boolean {
  return condition?.visible !== undefined || condition?.notVisible !== undefined;
}
