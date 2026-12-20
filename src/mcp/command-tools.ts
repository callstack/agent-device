import type { AgentDeviceClientConfig } from '@agent-device/contracts/client';
import { suggestClosestKey } from '@agent-device/contracts/command';
import {
  aliasInputRefusal,
  COMMON_INPUT_AUDIENCE,
  commandInputExample,
  findCommandMetadata,
  listCommandMetadata,
  listMcpCommandMetadata,
  operatorInputRefusal,
  type AgentDeviceClient,
  type BindingSettings,
  type CommandExecutionResult,
  type CommandMetadata,
  type CommandName,
  type DevicePin,
  type InputAudienceMap,
  type JsonSchema,
} from '@agent-device/command-surface';
import {
  formatCliOutput,
  responseWarningRoute,
  type CliOutput,
} from '@agent-device/command-output';
import { RESPONSE_LEVELS, type ResponseLevel } from '@agent-device/kernel/contracts';
import type { EnvMap, HostEnvironment } from '@agent-device/kernel/source-value';
import { mcpBody } from '@agent-device/command-registry/command-text';
import { resolveStructuredBatchCommandName } from '@agent-device/command-registry/batch-policy';
import {
  resolveCommandFrameworkTier,
  resolveCommandRecordsSessionAction,
  resolveCommandTimeoutPolicy,
} from '@agent-device/command-registry/registry';
import { MCP_COMMAND_OUTPUT_SCHEMAS } from './mcp-output-schemas.ts';
import {
  CONFIG_LOADER_AUDIENCE,
  MCP_TOOL_CONFIG_AUDIENCE,
  MCP_TOOL_CONFIG_KEYS,
  mcpToolConfigProperties,
} from './tool-control-fields.ts';
import { AppError } from '@agent-device/kernel/errors';
import { isRecord } from '@agent-device/kernel/record';
import { formatToolErrorText, normalizeToolError } from './tool-error.ts';
import { resolveMcpConfigDefaults } from './tool-input-config.ts';
import { projectStructuredContent } from './tool-result.ts';
import { createToolRefPinStore, type ToolRefPinStore } from './tool-ref-pins.ts';

export type ToolResult = {
  isError: boolean;
  structuredContent?: Record<string, unknown>;
  content: Array<{ type: 'text'; text: string }>;
};

type CommandToolExecutorDeps = {
  createClient?: (
    config: AgentDeviceClientConfig,
    devicePin?: DevicePin,
  ) => AgentDeviceClient | Promise<AgentDeviceClient>;
  runCommand?: (
    client: AgentDeviceClient,
    name: CommandName,
    input: Record<string, unknown>,
  ) => Promise<CommandExecutionResult>;
  structuredContent?: StructuredContentMode;
};

/**
 * When a result carries `structuredContent`. Unset, results are text only: clients that show the
 * model `structuredContent` instead of the text would otherwise replace the compact text with JSON.
 * `declared` returns it from every tool that declares an outputSchema, from other tools when the
 * call asks for machine output, and on every error; `agent-device mcp --structured` sets it.
 * `always` returns it from every call; a host that reads results as data, such as the AI SDK
 * adapter, sets it.
 */
type StructuredContentMode = 'declared' | 'always';

export type CommandToolExecutor = {
  /** `signal` cancels the call: an abort closes its in-flight daemon request and the call settles as an error result. */
  execute: (
    name: string,
    input: Record<string, unknown>,
    options?: { signal?: AbortSignal },
  ) => Promise<ToolResult>;
  /** A failure outside a resolved command call, shaped like this executor's own errors. */
  errorResult: (error: unknown) => Promise<ToolResult>;
};

type McpToolConfig = {
  client: AgentDeviceClientConfig;
};

const mcpCommandMetadata: ReadonlyMap<string, CommandMetadata<CommandName, unknown>> = new Map(
  listMcpCommandMetadata().map((metadata) => [metadata.name, metadata]),
);

/**
 * A common alias (`target` for `deviceTarget`) yields to a command that declares the same key
 * itself: `press` retired its own nested `target`, and that migration guidance must still answer.
 */
const COMMON_ALIAS_AUDIENCE: InputAudienceMap = Object.fromEntries(
  Object.entries(COMMON_INPUT_AUDIENCE).filter(([, audience]) => audience.kind === 'alias'),
);
const COMMON_INPUT_AUDIENCE_EXCEPT_ALIASES: InputAudienceMap = Object.fromEntries(
  Object.entries(COMMON_INPUT_AUDIENCE).filter(([, audience]) => audience.kind !== 'alias'),
);

/**
 * Every `operator` key any command declares. The deny side is deliberately
 * global rather than per-command: a screen that steers the model into writing a
 * credential must find no tool that takes it, and must be told the operator path
 * on whichever tool it tried. `retired` audiences stay per-command — a key one
 * command removed is simply unknown to the rest.
 */
const DECLARED_OPERATOR_AUDIENCE: InputAudienceMap = Object.fromEntries(
  listCommandMetadata().flatMap((metadata) =>
    Object.entries(metadata.inputAudience).filter(([, audience]) => audience.kind === 'operator'),
  ),
);

/**
 * Who may write each input key of one tool, merged from every declaration that
 * governs it: this command's own fields, the shared common fields, this
 * surface's own tool-config keys and config loaders, and every command-declared
 * operator key. `listCommandTools` and admission both read this, so a key can
 * never be hidden from the model yet admitted from the wire.
 *
 * The shared alias map is spread first, so a command that declares a field under an
 * alias's name (its own `target`, for example) keeps it. The command's own map comes next,
 * so an `operator` classification spread after it always outranks it. `retired` keys are admitted (the command's reader answers with
 * migration guidance), so a command that retired a key whose name another
 * declaration owns as `operator` must fail closed on the refusal, not open on
 * the guidance. Every operator key a command declares is already in
 * `DECLARED_OPERATOR_AUDIENCE`, so nothing is lost by letting the globals win.
 */
function toolInputAudience(metadata: AdmissionMetadata): InputAudienceMap {
  return {
    ...COMMON_ALIAS_AUDIENCE,
    ...metadata.inputAudience,
    ...COMMON_INPUT_AUDIENCE_EXCEPT_ALIASES,
    ...MCP_TOOL_CONFIG_AUDIENCE,
    ...CONFIG_LOADER_AUDIENCE,
    ...DECLARED_OPERATOR_AUDIENCE,
  };
}

/**
 * Tool-loading hints Claude Code reads from a tool's `_meta`. A client that defers tool schemas
 * loads an `alwaysLoad` tool up front instead of making the model search for it, and matches
 * `searchHint` keywords when the model does search.
 */
type ToolLoadingMeta = {
  'anthropic/searchHint'?: string;
  'anthropic/alwaysLoad'?: true;
};

/** `outputSchemas` advertises each typed tool's outputSchema; only a structured host returns data that matches it. */
export function listCommandTools(options: { outputSchemas: boolean }): Array<{
  name: string;
  title: string;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean };
  description: string;
  inputSchema: JsonSchema;
  outputSchema?: JsonSchema;
  _meta: ToolLoadingMeta;
}> {
  return Array.from(mcpCommandMetadata.values(), (definition) => {
    // The registry is keyed by the typed-result commands only (CommandResultMap),
    // so guard the lookup; untyped tools resolve to no outputSchema.
    const outputSchema =
      options.outputSchemas && definition.name in MCP_COMMAND_OUTPUT_SCHEMAS
        ? MCP_COMMAND_OUTPUT_SCHEMAS[definition.name as keyof typeof MCP_COMMAND_OUTPUT_SCHEMAS]
        : undefined;
    const advertised = advertisedInputSchema(definition.name, definition);
    return {
      name: definition.name,
      title: definition.title,
      annotations: {
        readOnlyHint: definition.effect === 'read',
        destructiveHint: definition.effect === 'destructive',
      },
      description: withTimeoutNote(definition.name, mcpBody(definition)),
      inputSchema: advertised,
      // Only typed commands carry an outputSchema; untyped tools stay
      // byte-identical to today (no key at all), additive-only.
      ...(outputSchema ? { outputSchema } : {}),
      _meta: toolLoadingMeta(definition),
    };
  });
}

/** The `'loop'` framework tier is the always-loaded set; see `CommandFrameworkTier`. */
function toolLoadingMeta(definition: CommandMetadata<string, unknown>): ToolLoadingMeta {
  return {
    ...(definition.searchHint === undefined
      ? {}
      : { 'anthropic/searchHint': definition.searchHint }),
    ...(resolveCommandFrameworkTier(definition.name) === 'loop'
      ? { 'anthropic/alwaysLoad': true as const }
      : {}),
  };
}

export function createCommandToolExecutor(deps: CommandToolExecutorDeps = {}): CommandToolExecutor {
  const refPins = createToolRefPinStore();
  return {
    errorResult: async (error) =>
      await buildErrorToolResult(error, deps.structuredContent, refPins, undefined, undefined),

    execute: async (toolName, input, options = {}) => {
      const metadata = mcpCommandMetadata.get(toolName);
      if (!metadata) {
        throw new AppError('INVALID_ARGS', 'Unknown command tool.');
      }
      const { name } = metadata;
      // Admission boundary. The MCP router (and the AI SDK adapter) forward raw
      // tools/call arguments verbatim, so this executor is the one place the
      // advertised schema is enforced. Every tool schema is
      // additionalProperties:false, but nothing checked it — so an unadvertised
      // key rode straight into config resolution. `config`/`remoteConfig` are
      // the dangerous case: `resolveMcpConfigDefaults` reads them as CLI flags
      // and loads that file, whose `daemonBaseUrl`/`daemonAuthToken` then reach
      // the command route — a model-writable redirect to an arbitrary endpoint
      // with the operator's token. Reject every raw key the advertised schema
      // does not list, BEFORE config/env defaults merge (operator env/config
      // values still resolve below — they never arrive as tool input).
      //
      // "Every tool schema is additionalProperties:false" holds for the keys a
      // schema can NAME. A nested command's input keys depend on a sibling
      // value, so `batch` cannot name them and declares that object free-form;
      // the flat scan below then looked straight past it. The second check
      // recurses there — see `findInadmissibleNestedCommandInput`.
      const rejection =
        findInadmissibleInput(name, metadata, input) ??
        findInadmissibleNestedCommandInput(metadata.inputSchema, input, name);
      if (rejection) {
        return await buildErrorToolResult(
          new AppError('INVALID_ARGS', rejection.message, compactHint(rejection.hint)),
          deps.structuredContent,
          refPins,
          undefined,
          input.session,
        );
      }
      const { captureHostEnvironment } = await import('@agent-device/host-kit/environment');
      const host = captureHostEnvironment(process);
      const supportedProperties = withMcpConfigSchema(name, metadata.inputSchema).properties;
      const {
        input: resolvedInput,
        binding,
        devicePin,
      } = resolveMcpConfigDefaults(name, input, supportedProperties, host);
      const config = readMcpToolConfig(resolvedInput, binding);
      const commandInput = stripMcpConfigFields(resolvedInput);
      const pinnedInput = refPins.pinInput(name, commandInput, config.client.stateDir);
      // One host per tool call: the client's ensuring transport and the output formatter resolve
      // the daemon and the styling from the same host the executor captured (#3794).
      const client = await createClient(deps, config.client, host, options.signal, devicePin);
      try {
        const result = await (deps.runCommand ?? runCommand)(client, name, pinnedInput);
        const publishesRefFrame =
          name === 'snapshot'
            ? isRecord(result) && 'refsGeneration' in result && result.refsGeneration !== undefined
            : true;
        if (publishesRefFrame) {
          refPins.mergeCommandResult(name, result, config.client.stateDir, commandInput.session);
        }
        return {
          isError: false,
          ...(returnsStructuredContent(deps.structuredContent, name, config)
            ? { structuredContent: await projectStructuredContent(name, result) }
            : {}),
          content: [
            {
              type: 'text',
              // Render from the UNPINNED input: the model typed plain refs and
              // must never see generation suffixes (zero token cost).
              text: await renderToolText({
                name,
                input: commandInput,
                result,
                env: host.env,
                config,
              }),
            },
          ],
        };
      } catch (error) {
        return await buildErrorToolResult(
          error,
          deps.structuredContent,
          refPins,
          config.client.stateDir,
          commandInput.session,
        );
      }
    },
  };
}

/**
 * ADR 0012: a command error is a ref-issuing result — `isError: true`, the
 * normalized error as `structuredContent` for a structured host, and an `available`
 * `divergence.screen`'s refs merged/pinned at `refsGeneration` like any
 * ref-issuing success. Merge-only; never clears existing pins.
 */
async function buildErrorToolResult(
  error: unknown,
  mode: StructuredContentMode | undefined,
  refPins: ToolRefPinStore,
  stateDir: string | undefined,
  session: unknown,
): Promise<ToolResult> {
  const normalized = normalizeToolError(error);
  refPins.mergeErrorDetails(normalized.details, stateDir, session);
  return {
    isError: true,
    ...(mode ? { structuredContent: normalized } : {}),
    content: [{ type: 'text', text: formatToolErrorText(normalized) }],
  };
}

async function createClient(
  deps: CommandToolExecutorDeps,
  config: AgentDeviceClientConfig,
  host: HostEnvironment,
  signal: AbortSignal | undefined,
  devicePin: DevicePin | undefined,
): Promise<AgentDeviceClient> {
  if (deps.createClient) return await deps.createClient(config, devicePin);
  const { createAgentDeviceClient } = await import('@agent-device/client');
  const {
    createEnsuredDaemonTransport,
    createIdentityReaderResolver,
    withScopedIdentityReader,
  } = await import('@agent-device/daemon-client');
  const { resolveDaemonPaths } = await import('@agent-device/daemon-contracts/daemon-resolution');
  const { readCloudConnection, withCloudConnectionOwner } =
    await import('../cli/connection/cloud-connection-record.ts');
  // One client per tool call, so each call ensures the daemon it is about to use.
  const ensuring = createEnsuredDaemonTransport({
    host,
    admit: (start, _phase, req) => {
      const { baseDir: stateDir } = resolveDaemonPaths(
        req.flags?.stateDir ?? host.env.AGENT_DEVICE_STATE_DIR,
        host,
      );
      const location = { stateDir, session: req.session ?? 'default' };
      return readCloudConnection(location)
        ? withCloudConnectionOwner(location, undefined, start)
        : start();
    },
  });
  // The installed reader answers this client's local process-identity reads — the daemon launch's
  // birth probe included. A remote request never reads local identity, and the embedder's client
  // above already returned before any of this.
  const identityResolver = createIdentityReaderResolver(host);
  return createAgentDeviceClient(config, {
    host,
    devicePin,
    // The client builds the same request the daemon transport takes; its type only differs in the
    // session being optional, which `sendToDaemon` defaults. The call's signal rides every request
    // the command makes, so a cancelled call closes whichever request is in flight.
    transport: async (req, context) => {
      const send = () =>
        ensuring(req as Parameters<typeof ensuring>[0], signal ? { ...context, signal } : context);
      if (req.flags?.daemonBaseUrl ?? host.env.AGENT_DEVICE_DAEMON_BASE_URL) return await send();
      return await withScopedIdentityReader(identityResolver, send, signal);
    },
  });
}

async function runCommand(
  client: AgentDeviceClient,
  name: CommandName,
  input: Record<string, unknown>,
): Promise<CommandExecutionResult> {
  const commandSurface = await import('@agent-device/command-surface');
  return await commandSurface.runCommand(client, name, input);
}

/** See {@link StructuredContentMode}: a declared tool must return its declared `structuredContent`. */
function returnsStructuredContent(
  mode: StructuredContentMode | undefined,
  name: CommandName,
  config: McpToolConfig,
): boolean {
  if (mode === 'always') return true;
  if (mode !== 'declared') return false;
  return name in MCP_COMMAND_OUTPUT_SCHEMAS || rendersJsonText(config);
}

function readMcpToolConfig(
  record: Record<string, unknown>,
  binding: BindingSettings,
): McpToolConfig {
  return { client: { ...readClientConfig(record), ...readLockConfig(binding) } };
}

/** Only an active lock adds keys, so the default request shape stays untouched. */
function readLockConfig(binding: BindingSettings): AgentDeviceClientConfig {
  if (!binding.lockPolicy) return {};
  return {
    lockPolicy: binding.lockPolicy,
    ...(binding.defaultPlatform ? { lockPlatform: binding.defaultPlatform } : {}),
  };
}

function readClientConfig(record: Record<string, unknown>): AgentDeviceClientConfig {
  const stateDir = record.stateDir;
  const cost = record.cost;
  const responseLevel = record.responseLevel;
  const client: AgentDeviceClientConfig = {};
  if (stateDir !== undefined) {
    if (typeof stateDir !== 'string' || stateDir.length === 0) {
      throw new AppError('INVALID_ARGS', 'Expected stateDir to be a non-empty string.');
    }
    client.stateDir = stateDir;
  }
  if (cost !== undefined) {
    if (typeof cost !== 'boolean') {
      throw new AppError('INVALID_ARGS', 'Expected cost to be a boolean.');
    }
    // Only set when explicitly true so the default request shape is untouched
    // (cost rides on response.data → structuredContent only when opted in).
    if (cost) client.cost = true;
  }
  // Only set when it names a known level so the default request shape is
  // untouched (responseLevel rides on meta.responseLevel only when opted in).
  const level = readResponseLevel(responseLevel);
  if (level !== undefined) client.responseLevel = level;
  return client;
}

function readResponseLevel(value: unknown): ResponseLevel | undefined {
  if (value === undefined) return undefined;
  const level = RESPONSE_LEVELS.find((candidate) => candidate === value);
  if (level === undefined) {
    throw new AppError(
      'INVALID_ARGS',
      "Expected responseLevel to be one of 'digest', 'default', or 'full'.",
    );
  }
  return level;
}

function stripMcpConfigFields(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(input).filter(([key]) => !MCP_TOOL_CONFIG_KEYS.has(key)),
  );
}

type AdmissionMetadata = Pick<
  CommandMetadata<string, unknown>,
  'inputSchema' | 'inputAudience' | 'inputExample'
>;

/** Why admission refused a call, and for an unknown argument, a call the tool accepts. */
type AdmissionRejection = { message: string; hint?: string };

function compactHint(hint: string | undefined): { hint: string } | undefined {
  return hint === undefined ? undefined : { hint };
}

/**
 * The advertised schema for a tool — exactly what `listCommandTools` exposes.
 * Admission derives from this same function so a key can never be hidden from
 * the model yet admitted from the wire.
 */
function advertisedInputSchema(
  name: CommandName,
  metadata: AdmissionMetadata,
): JsonSchema & { properties: Record<string, JsonSchema> } {
  const audience = toolInputAudience(metadata);
  const schema = withMcpConfigSchema(name, metadata.inputSchema);
  return {
    ...schema,
    properties: Object.fromEntries(
      Object.entries(schema.properties).filter(([key]) => audience[key] === undefined),
    ),
  };
}

/**
 * The first raw input key the advertised schema does not list, with guidance, or
 * undefined. Flat admission is canonical-only. Nested admission (`nested`)
 * checks only the operator boundary: every other key is left to the batch
 * reader, which answers undeclared keys with the typed
 * `batch_step_unknown_input_key` refusal.
 */
function findInadmissibleInput(
  name: CommandName,
  metadata: AdmissionMetadata,
  input: Record<string, unknown>,
  options?: { nested?: boolean },
): AdmissionRejection | undefined {
  const advertised = advertisedInputSchema(name, metadata).properties;
  const audience = toolInputAudience(metadata);
  for (const key of Object.keys(input)) {
    const rejection = inadmissibleKey(
      name,
      metadata,
      key,
      advertised,
      audience,
      options?.nested === true,
    );
    if (rejection !== undefined) return rejection;
  }
  return undefined;
}

/**
 * The admission verdict for one raw input key. Flat admission is canonical-only
 * and retired keys are admitted; nested admission additionally admits the
 * alias spellings the nested reader canonicalizes.
 */
function inadmissibleKey(
  name: CommandName,
  metadata: AdmissionMetadata,
  key: string,
  advertised: Record<string, JsonSchema>,
  audience: InputAudienceMap,
  nested: boolean,
): AdmissionRejection | undefined {
  if (Object.hasOwn(advertised, key)) return undefined;
  // `Object.hasOwn`, not a plain lookup: `key` is a raw tool argument name, so
  // `__proto__`/`constructor`/`toString` would otherwise read a value off
  // `Object.prototype` and classify against it.
  const keyAudience = Object.hasOwn(audience, key) ? audience[key] : undefined;
  if (nested) {
    // Nested admission protects the operator boundary only. Every other key is
    // deferred to `readBatchDaemonStep`, so one typed refusal
    // (`batch_step_unknown_input_key` + `unknownKeys`) answers on the CLI, Node,
    // MCP and AI SDK surfaces instead of a second, untyped admission error here.
    return keyAudience?.kind === 'operator'
      ? { message: operatorInputRefusal(key, keyAudience.source) }
      : undefined;
  }
  if (keyAudience === undefined) return unknownKeyRejection(name, metadata, key, advertised);
  // Retired keys are absent from the advertised schema but still recognized:
  // admit them so the command's own reader answers with migration guidance
  // (e.g. maxSize -> "use --scale") instead of a bare unknown-key rejection.
  if (keyAudience.kind === 'retired') return undefined;
  if (keyAudience.kind === 'operator') {
    return { message: operatorInputRefusal(key, keyAudience.source) };
  }
  if (keyAudience.kind === 'alias') {
    return nested ? undefined : { message: aliasInputRefusal(key, keyAudience.of) };
  }
  return unknownKeyRejection(name, metadata, key, advertised);
}

/** The refusal an undeclared key answers with, recovering through the nearest-key rule. */
function unknownKeyRejection(
  name: CommandName,
  metadata: AdmissionMetadata,
  key: string,
  advertised: Record<string, JsonSchema>,
): AdmissionRejection {
  const suggestion = suggestClosestKey(key, Object.keys(advertised));
  return {
    message:
      `${key} is not an accepted argument for the ${name} tool.` +
      (suggestion === undefined ? '' : ` Did you mean ${suggestion}?`),
    hint: `Example call: ${name} ${JSON.stringify(commandInputExample(metadata))}`,
  };
}

/**
 * The first inadmissible key inside a NESTED command input, with guidance, or
 * undefined.
 *
 * {@link findInadmissibleInput} reads the FLAT keys of a tool call, which is the
 * whole boundary for a tool whose schema is `additionalProperties:false` all the
 * way down. `batch` is not: a step's accepted keys depend on its sibling
 * `command`, which JSON Schema cannot express, so `steps[].input` is declared
 * free-form and the flat scan looked straight past it. Everything the flat scan
 * refuses was therefore admitted one level in — and `readBatchDaemonStep`
 * projects a step's input into per-step daemon request FLAGS, where
 * `iosSimulatorDeviceSet` picks the simulator device set `resolveTargetDevice`
 * searches and `iosXctestrunFile` picks the `.xctestrun` the Apple runner
 * launches. That is the operator-infrastructure write
 * {@link OPERATOR_INPUT_GUIDANCE} exists to refuse, reached through the one
 * input the model is invited to nest.
 *
 * So the schema declares where those objects are (`commandInputFor` names the
 * sibling holding the command name) and this walks the tool's own schema against
 * the raw arguments, checking each one with {@link findInadmissibleInput}
 * against that command's advertised schema. Nested admission refuses the
 * operator keys flat admission refuses and nothing else. Every other key —
 * declared, alias, retired or undeclared — is deferred to
 * `readBatchDaemonStep`, whose `batch_step_unknown_input_key` refusal carries
 * the unknown keys and the nearest accepted spelling as typed data on the CLI,
 * Node, MCP and AI SDK surfaces.
 */
function findInadmissibleNestedCommandInput(
  schema: JsonSchema | undefined,
  value: unknown,
  path: string,
): AdmissionRejection | undefined {
  if (!schema || value === undefined) return undefined;
  if (Array.isArray(value)) {
    return firstRejection(value, (item, index) =>
      findInadmissibleNestedCommandInput(schema.items, item, `${path}[${index}]`),
    );
  }
  if (!isRecord(value)) return undefined;
  return (
    firstRejection(schema.oneOf ?? [], (branch) =>
      findInadmissibleNestedCommandInput(branch, value, path),
    ) ??
    firstRejection(Object.entries(schema.properties ?? {}), ([key, property]) =>
      Object.hasOwn(value, key)
        ? findInadmissibleNestedProperty(property, value, key, `${path}.${key}`)
        : undefined,
    )
  );
}

function findInadmissibleNestedProperty(
  property: JsonSchema,
  parent: Record<string, unknown>,
  key: string,
  path: string,
): AdmissionRejection | undefined {
  const commandKey = property.commandInputFor;
  if (commandKey === undefined) {
    return findInadmissibleNestedCommandInput(property, parent[key], path);
  }
  const nested = parent[key];
  // Resolve exactly as the nested reader does, never by matching the raw value:
  // a step is normalized before it runs, so ` SNAPSHOT ` is no command here and
  // `snapshot` there — admission would check nothing and the daemon would run it
  // with the operator paths still aboard. `resolveStructuredBatchCommandName` is
  // the function the readers themselves call, so the two cannot drift apart.
  const command = resolveStructuredBatchCommandName(parent[commandKey]);
  // A name that resolves to nothing leaves nothing to check against, and nothing
  // to protect: the reader refuses that step, so nothing it carries reaches a
  // daemon request flag. Reporting it is the reader's job — answering here would
  // bury the real error under a key complaint.
  if (command === undefined || !isRecord(nested)) return undefined;
  const metadata = findCommandMetadata(command);
  if (metadata === undefined) return undefined;
  const rejection = findInadmissibleInput(command, metadata, nested, { nested: true });
  if (rejection === undefined) return undefined;
  const step = { [commandKey]: command, [key]: commandInputExample(metadata) };
  return {
    message: `${path}: ${rejection.message}`,
    ...(rejection.hint === undefined ? {} : { hint: `Example step: ${JSON.stringify(step)}` }),
  };
}

function firstRejection<TItem>(
  items: readonly TItem[],
  check: (item: TItem, index: number) => AdmissionRejection | undefined,
): AdmissionRejection | undefined {
  for (const [index, item] of items.entries()) {
    const rejection = check(item, index);
    if (rejection) return rejection;
  }
  return undefined;
}

/**
 * AS-011 answer: the client request envelope from the descriptor registry
 * (timeout-policy, ADR 0008), declared on the tool description so the surface
 * documents it and cannot drift from the enforced value.
 */
function withTimeoutNote(name: CommandName, description: string): string {
  const policy = resolveCommandTimeoutPolicy(name);
  if (policy.envelopeMs === 'unbounded') {
    return `${description} Streams progress; no fixed client timeout.`;
  }
  const seconds = Math.round(policy.envelopeMs / 1000);
  return policy.budget.source === 'none'
    ? `${description} Times out after ${seconds}s.`
    : `${description} Times out after ${seconds}s; a caller-supplied budget extends it.`;
}

function withMcpConfigSchema(
  name: CommandName,
  schema: JsonSchema,
): JsonSchema & { properties: Record<string, JsonSchema> } {
  const noRecord = resolveCommandRecordsSessionAction(name);
  return {
    ...schema,
    properties: {
      ...schema.properties,
      ...(noRecord && !schema.properties?.noRecord
        ? {
            noRecord: {
              type: 'boolean',
              description: 'Do not record this action.',
            },
          }
        : {}),
      ...mcpToolConfigProperties(),
    },
  };
}

async function renderToolText(params: {
  name: CommandName;
  input: Record<string, unknown>;
  result: CommandExecutionResult;
  env: EnvMap;
  config: McpToolConfig;
}): Promise<string> {
  // A non-default responseLevel (digest/full) hands back a leveled payload whose
  // shape the optimized CLI formatters do not understand (e.g. the snapshot
  // formatter expects `nodes`, which the digest drops) — rendering it through
  // them would print misleading text. The cost rides only on the data, which the
  // formatters drop. Emit the payload verbatim as JSON instead.
  if (rendersJsonText(params.config)) {
    return renderJsonText(params.result);
  }
  const cliOutput = await formatCliOutput({
    name: params.name,
    input: params.input,
    result: params.result,
    env: params.env,
    stderrIsTTY: Boolean(process.stderr.isTTY),
    reader: 'model',
  });
  if (typeof cliOutput?.text !== 'string') return renderJsonText(cliOutput?.data ?? params.result);
  return toolTextWithWarnings(params.name, cliOutput);
}

/**
 * A model reads one string and has no second stream, so a `parseableOutput` command's stderr-routed
 * warnings (#2682) belong in the tool text. Nothing else moves: a formatter's own stderr note stays
 * out of it, exactly as before.
 */
function toolTextWithWarnings(name: CommandName, cliOutput: CliOutput): string {
  const text = cliOutput.text ?? '';
  if (responseWarningRoute(findCommandMetadata(name)) !== 'stderr') return text;
  const stderr = cliOutput.stderr?.trimEnd() ?? '';
  return stderr === '' ? text : `${text}${text.endsWith('\n') ? '' : '\n'}${stderr}`;
}

/** Machine output requested: a leveled payload, or the cost that rides only on the data. */
function rendersJsonText(config: McpToolConfig): boolean {
  const { responseLevel, cost } = config.client;
  return (responseLevel !== undefined && responseLevel !== 'default') || cost === true;
}

function renderJsonText(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value);
}
