import {
  FIND_VALUE_REQUIRED_MESSAGE,
  findAmbiguousMatchMessage,
  findBestMatchesByLocator,
  narrowFindMatches,
  buildSelectorChainForNode,
  parseFindSelectorExpression,
  type FindAction,
  type FindLocator,
} from '@agent-device/selectors';
import {
  listSelectorPipelineMatches,
  resolveSelectorPipeline,
  type SelectorPipelineHooks,
  findOneNodeCandidates,
} from '@agent-device/selectors/selector-pipeline';
import { SELECTOR_PIPELINE_POLICIES } from '@agent-device/selectors/selector-pipeline-policy';
import type { SnapshotNode } from '@agent-device/kernel/snapshot';
import { sharedReadableText } from '@agent-device/contracts/snapshot';
import { isSparseSnapshotQualityVerdict } from '@agent-device/capture-kit/snapshot-quality-verdict';
import { elementMatchCandidateDetails } from '@agent-device/capture-kit/snapshot-lines';
import type { AgentDeviceRuntime, CommandContext } from '@agent-device/contracts/runtime-contract';
import { AppError } from '@agent-device/kernel/errors';
import { findNoMatchRefusal } from '@agent-device/selectors/interaction-error';
import type {
  InteractionElementTarget,
  FindReadResult,
  ResolvedTarget,
} from '@agent-device/contracts/interaction';
import type { RuntimeCommand } from '../../runtime-types.ts';
import { assertExpectedResolvedTarget } from './replay-target-guard.ts';
import type { ExpectedResolvedTarget } from './interaction-resolution-request.ts';
import {
  type CapturedSnapshot,
  type SelectorSnapshotOptions,
  captureSelectorSnapshot,
  observationReadFailure,
  readText,
  requireSnapshotSession,
  resolveRefNode,
} from './selector-read-shared.ts';
import { findSnapshotScope, sparseSelectorSnapshotError } from './selector-read-utils.ts';
import { deriveSelectorCapturePolicy } from './selector-capture-policy.ts';
import { createWaitPolling, type WaitPollDeadline, waitTimeoutError } from './wait-polling.ts';
import {
  createSelectorWaitCommands,
  type WaitCommandOptions,
  type WaitCommandResult,
} from './selector-wait.ts';
import {
  DEFAULT_STABLE_QUIET_MS,
  runStableCaptureLoop,
  TINY_STABLE_TREE_HINT,
  TINY_STABLE_TREE_NODE_COUNT,
} from './stable-capture.ts';

export type { SelectorSnapshotOptions } from './selector-read-shared.ts';
export type { WaitCommandOptions, WaitCommandResult } from './selector-wait.ts';
export type { InteractionElementTarget, ResolvedTarget };

export type FindReadCommandOptions = CommandContext & {
  locator?: FindLocator;
  query: string;
  action: Extract<FindAction['kind'], 'exists' | 'wait' | 'get_text' | 'get_attrs' | 'list'>;
  timeoutMs?: number;
  /** `--first`/`--last`: the explicit narrowing a value read (`get text`/`get attrs`) accepts. */
  findFirst?: boolean;
  findLast?: boolean;
} & SelectorSnapshotOptions;

export type FindReadCommandResult = FindReadResult;

export type GetCommandOptions = CommandContext &
  SelectorSnapshotOptions & {
    property: 'text' | 'attrs';
    target: InteractionElementTarget;
    /** ADR 0012 step 4: replay-only post-resolution guard; see resolution.ts. */
    expectedResolvedTarget?: ExpectedResolvedTarget;
  };

export type GetCommandResult =
  | {
      kind: 'text';
      target: ResolvedTarget;
      text: string;
      node: SnapshotNode;
      selectorChain?: string[];
      /** ADR 0012 decision 3: the tree `node` was resolved from, for record-time evidence. */
      preActionNodes: SnapshotNode[];
    }
  | {
      kind: 'attrs';
      target: ResolvedTarget;
      node: SnapshotNode;
      selectorChain?: string[];
      /** ADR 0012 decision 3: the tree `node` was resolved from, for record-time evidence. */
      preActionNodes: SnapshotNode[];
    };

const selectorWaitCommands = createSelectorWaitCommands<AgentDeviceRuntime>({
  captureSnapshot: captureSelectorSnapshot,
  requireSnapshot: requireSnapshotSession,
  stable: {
    defaultQuietMs: DEFAULT_STABLE_QUIET_MS,
    tinyTreeHint: TINY_STABLE_TREE_HINT,
    tinyTreeNodeCount: TINY_STABLE_TREE_NODE_COUNT,
    capture: runStableCaptureLoop,
  },
});

export const waitCommand: RuntimeCommand<WaitCommandOptions, WaitCommandResult> =
  selectorWaitCommands.waitCommand;

export const findCommand: RuntimeCommand<FindReadCommandOptions, FindReadCommandResult> = async (
  runtime,
  options,
): Promise<FindReadCommandResult> => {
  const locator = options.locator ?? 'any';
  if (!options.query) {
    throw new AppError('INVALID_ARGS', FIND_VALUE_REQUIRED_MESSAGE);
  }
  if (options.action === 'wait') {
    return await waitForFindMatch(runtime, options, locator);
  }
  if (options.action === 'list') {
    return await listFindMatches(runtime, options, locator);
  }

  if (options.action === 'exists') {
    const { match } = await findFirstLocatorMatch(runtime, options, locator);
    if (!match) throw findNoMatchFailure();
    return { kind: 'found', found: true };
  }

  const { capture, match, matches } = await findValueReadMatch(runtime, options, locator);
  if (options.action === 'get_attrs') return { kind: 'attrs', ...refAddress(match), node: match };
  const text = await readText(runtime, capture, match, matches);
  return { kind: 'text', ...refAddress(match), text, node: match };
};

export const getCommand: RuntimeCommand<GetCommandOptions, GetCommandResult> = async (
  runtime,
  options,
): Promise<GetCommandResult> => {
  if (options.target.kind === 'ref') {
    const capture = await requireSnapshotSession(runtime, options.session);
    const resolved = resolveRefNode(capture.snapshot.nodes, options.target.ref, {
      fallbackLabel: options.target.fallbackLabel ?? '',
      invalidRefMessage: 'get text requires a ref like @e2',
      notFoundMessage: `Ref ${options.target.ref} not found`,
    });
    assertExpectedResolvedTarget(
      resolved.node,
      capture.snapshot.nodes,
      options.expectedResolvedTarget,
      'get',
    );
    const selectorChain = buildSelectorChainForNode(resolved.node, runtime.backend.platform, {
      action: 'get',
      nodes: capture.snapshot.nodes,
    });
    const target = { kind: 'ref' as const, ref: `@${resolved.ref}` };
    const preActionNodes = capture.snapshot.nodes;
    if (options.property === 'attrs') {
      return { kind: 'attrs', target, node: resolved.node, selectorChain, preActionNodes };
    }
    const text = await readText(runtime, capture, resolved.node);
    return { kind: 'text', target, text, node: resolved.node, selectorChain, preActionNodes };
  }

  const resolved = await resolveSelectorNode(runtime, options, options.session ?? 'default', {
    selector: options.target.selector,
    policy:
      options.property === 'text'
        ? SELECTOR_PIPELINE_POLICIES.readText
        : SELECTOR_PIPELINE_POLICIES.readUnique,
    hooks: {
      onResolved: (node, nodes) =>
        assertExpectedResolvedTarget(node, nodes, options.expectedResolvedTarget, 'get'),
    },
  });

  const selectorChain = buildSelectorChainForNode(resolved.node, runtime.backend.platform, {
    action: 'get',
    nodes: resolved.capture.snapshot.nodes,
  });

  if (options.property === 'attrs') {
    return {
      kind: 'attrs',
      target: { kind: 'selector', selector: resolved.selector },
      node: resolved.node,
      selectorChain,
      preActionNodes: resolved.capture.snapshot.nodes,
    };
  }

  const text = await readText(runtime, resolved.capture, resolved.node, resolved.matches);
  return {
    kind: 'text',
    target: { kind: 'selector', selector: resolved.selector },
    text,
    node: resolved.node,
    selectorChain,
    preActionNodes: resolved.capture.snapshot.nodes,
  };
};

async function waitForFindMatch(
  runtime: AgentDeviceRuntime,
  options: FindReadCommandOptions,
  locator: FindLocator,
): Promise<FindReadCommandResult> {
  const polling = createWaitPolling(
    runtime,
    options,
    options.timeoutMs,
    SELECTOR_PIPELINE_POLICIES.findWait,
  );
  let deadline: WaitPollDeadline | undefined;
  while (polling.hasTimeRemaining()) {
    // A presence check never consumes scroll hints, so every poll skips deriving them —
    // otherwise a single pathological `dumpsys activity top` call can eat the whole wait
    // budget from inside this loop (#1270).
    const poll = await polling.capture(
      async (signal) =>
        await findFirstLocatorMatch(runtime, { ...options, signal }, locator, {
          includeHiddenContentHints: false,
        }),
    );
    if (poll.timedOut) {
      deadline = poll.deadline;
      break;
    }
    if (poll.value?.match) {
      return { kind: 'found', found: true, waitedMs: polling.waitedMs() };
    }
    await polling.sleepUntilNextPoll();
  }
  throw waitTimeoutError('find wait timed out', polling, deadline);
}

/**
 * `find <q> list` (#1625): the inspection path. Returns EVERY match — unique
 * included — with its ref, and never narrows or taps. The old recovery hint
 * told agents to run bare `find` to "list matches", which clicks a unique
 * match; this is the surface that guidance actually needed.
 */
async function listFindMatches(
  runtime: AgentDeviceRuntime,
  options: FindReadCommandOptions,
  locator: FindLocator,
): Promise<Extract<FindReadCommandResult, { kind: 'list' }>> {
  const selectorExpression = parseFindSelectorExpression(locator, options.query);
  const capture = await captureFindCandidates(runtime, options);
  const matched = selectorExpression
    ? (listSelectorPipelineMatches(
        SELECTOR_PIPELINE_POLICIES.readList,
        capture.snapshot.nodes,
        selectorExpression,
        { platform: runtime.backend.platform },
      ).list?.matchedNodes ?? [])
    : findBestMatchesByLocator(capture.snapshot.nodes, locator, options.query, {}).matches;
  return {
    kind: 'list',
    matches: matched.map((node) => ({ ...refAddress(node), node })),
  };
}

/**
 * `find <q> get text|attrs` (#4685): a value read binds ONE node of `findOneNodeCandidates`, the set
 * mutating find binds (#1625). Several matches refuse with the candidate list unless `--first` or
 * `--last` picks one, or `get text` finds one text on all of them. Presence (`exists`, `wait`)
 * stays first-match.
 */
async function findValueReadMatch(
  runtime: AgentDeviceRuntime,
  options: FindReadCommandOptions,
  locator: FindLocator,
): Promise<{ capture: CapturedSnapshot; match: SnapshotNode; matches?: number }> {
  const capture = await captureFindCandidates(runtime, options);
  const matched = findOneNodeCandidates({
    pipeline: SELECTOR_PIPELINE_POLICIES.findRead,
    nodes: capture.snapshot.nodes,
    locator,
    query: options.query,
    selectorExpression: parseFindSelectorExpression(locator, options.query),
    platform: runtime.backend.platform,
  });
  if (matched.length === 0) throw findNoMatchFailure();
  if (matched.length === 1) return { capture, match: matched[0]! };
  const narrowed = narrowFindMatches(matched, options);
  if (!narrowed && options.action === 'get_text' && sharedReadableText(matched)) {
    const match = matched.reduce((first, node) => (node.index < first.index ? node : first));
    return { capture, match, matches: matched.length };
  }
  if (!narrowed) {
    throw new AppError(
      'AMBIGUOUS_MATCH',
      findAmbiguousMatchMessage(matched.length, locator, options.query),
      { locator, query: options.query, ...elementMatchCandidateDetails(matched) },
    );
  }
  return { capture, match: narrowed };
}

function findNoMatchFailure(): AppError {
  const { message, details } = findNoMatchRefusal();
  return new AppError('COMMAND_FAILED', message, details);
}

/** One stored, unscoped capture: `list` and the value reads both need every match in it. */
async function captureFindCandidates(
  runtime: AgentDeviceRuntime,
  options: FindReadCommandOptions,
): Promise<CapturedSnapshot> {
  // CONSERVATIVE: Deliberately UNSCOPED. findSnapshotScope narrows the capture to the first label
  // match's subtree, which hides every other match, so neither a list nor an ambiguity check could
  // see them. Revisit only if scoped capture can keep every matching subtree.
  const capture = await captureSelectorSnapshot(runtime, options, {
    updateSession: true,
    ...deriveSelectorCapturePolicy(),
  });
  if (isSparseSnapshotQualityVerdict(capture.snapshot.snapshotQuality)) {
    throw sparseSelectorSnapshotError(capture.snapshot.snapshotQuality);
  }
  return capture;
}

/**
 * The address an agent acts on, when this node has one. Where the capture's producer mints its own
 * refs (`backend-issued`, web) a node it left unaddressed carries none, and listing one would offer
 * an agent something the next command refuses; where refs were minted densely by `attachRefs`
 * (Apple, Android, Linux) every node has one. Read the field, never the mode.
 */
function refAddress(node: SnapshotNode): { ref?: string } {
  return node.ref === undefined ? {} : { ref: `@${node.ref}` };
}

async function findFirstLocatorMatch(
  runtime: AgentDeviceRuntime,
  options: FindReadCommandOptions,
  locator: FindLocator,
  captureOverrides?: { includeHiddenContentHints?: boolean },
): Promise<{ capture: CapturedSnapshot; match: SnapshotNode | undefined }> {
  const selectorExpression = parseFindSelectorExpression(locator, options.query);
  const capture = await captureSelectorSnapshot(runtime, options, {
    updateSession: true,
    scope: findSnapshotScope(runtime.backend.platform, locator, options.query, selectorExpression),
    includeHiddenContentHints: captureOverrides?.includeHiddenContentHints,
    ...deriveSelectorCapturePolicy(),
  });
  if (isSparseSnapshotQualityVerdict(capture.snapshot.snapshotQuality)) {
    throw sparseSelectorSnapshotError(capture.snapshot.snapshotQuality);
  }
  if (selectorExpression) {
    const outcome = await resolveSelectorPipeline(
      SELECTOR_PIPELINE_POLICIES.readAny,
      capture.snapshot.nodes,
      selectorExpression,
      { platform: runtime.backend.platform },
    );
    return { capture, match: outcome.kind === 'target' ? outcome.node : undefined };
  }
  const match = findBestMatchesByLocator(capture.snapshot.nodes, locator, options.query, {
    requireRect: false,
  }).matches[0];
  return { capture, match };
}

/**
 * `get` names the two pipeline rows it may consume by type: `readText`
 * answers when every match shows one text, `readUnique` fails closed, and both
 * observe rather than act. Any other row is a compile error here rather than a
 * silent change to what `get` binds to or which structural stages it runs.
 */
type GetPipelinePolicy = (typeof SELECTOR_PIPELINE_POLICIES)['readText' | 'readUnique'];

async function resolveSelectorNode(
  runtime: AgentDeviceRuntime,
  options: GetCommandOptions,
  sessionName: string,
  params: { selector: string; policy: GetPipelinePolicy; hooks?: SelectorPipelineHooks },
): Promise<{ capture: CapturedSnapshot; node: SnapshotNode; selector: string; matches: number }> {
  const capture = await captureSelectorSnapshot(
    runtime,
    { ...options, session: sessionName },
    {
      updateSession: true,
      ...deriveSelectorCapturePolicy(),
    },
  );
  const outcome = await resolveSelectorPipeline(
    params.policy,
    capture.snapshot.nodes,
    params.selector,
    { platform: runtime.backend.platform },
    params.hooks,
  );
  if (outcome.kind !== 'target') {
    throw observationReadFailure({
      outcome,
      selectorExpression: params.selector,
      command: 'get',
    });
  }
  return {
    capture,
    node: outcome.node,
    selector: outcome.selector,
    matches: outcome.matches,
  };
}
