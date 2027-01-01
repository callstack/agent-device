import fs from 'node:fs';
import { admitCredentialDestination } from '@agent-device/host-kit/credential-admission';
import {
  COMPANION_TUNNEL_LEASE_CHECK_INTERVAL_MS,
  COMPANION_TUNNEL_RECONNECT_DELAY_MS,
  ENV_COMPANION_TUNNEL_BEARER_TOKEN,
  ENV_COMPANION_TUNNEL_LAUNCH_URL,
  ENV_COMPANION_TUNNEL_LOCAL_BASE_URL,
  ENV_COMPANION_TUNNEL_REGISTER_PATH,
  ENV_COMPANION_TUNNEL_SCOPE_LEASE_ID,
  ENV_COMPANION_TUNNEL_SCOPE_RUN_ID,
  ENV_COMPANION_TUNNEL_SCOPE_TENANT_ID,
  ENV_COMPANION_TUNNEL_SERVER_BASE_URL,
  ENV_COMPANION_TUNNEL_STATE_PATH,
  ENV_COMPANION_TUNNEL_UNREGISTER_PATH,
  METRO_COMPANION_RUN_ARG,
  WS_READY_STATE_OPEN,
  MissingCompanionEnvError,
  type CompanionTunnelWorkerOptions,
} from './client-companion-tunnel-contract.ts';
import type {
  MetroTunnelRequestMessage as MetroCompanionRequest,
  MetroTunnelResponseMessage,
} from './metro-tunnel-messages.ts';
import { normalizeBaseUrl } from '../metro/base-url.ts';

const COMPANION_REGISTER_TIMEOUT_MS = 5_000;
const COMPANION_REGISTER_MAX_RETRY_DELAY_MS = 60_000;

export type CompanionTunnelWorkerRuntime = {
  exit?: (code: number) => void;
  leaseCheckIntervalMs?: number;
  reconnectDelayMs?: number;
  registerProcessSignals?: boolean;
};

class CompanionRegistrationError extends Error {
  readonly retryable: boolean;
  readonly retryAfterMs: number | undefined;

  constructor(message: string, retryable: boolean, retryAfterMs?: number) {
    super(message);
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
  }
}

function createHeaders(serverBaseUrl: string, token: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    ...(serverBaseUrl.includes('ngrok') ? { 'ngrok-skip-browser-warning': '1' } : {}),
  };
}

function formatResponseSnippet(text: string): string {
  const normalized = text.replaceAll(/\s+/g, ' ').trim();
  return normalized.length > 300 ? `${normalized.slice(0, 300)}...` : normalized;
}

function resolveRegisterPath(options: CompanionTunnelWorkerOptions): string {
  return options.registerPath;
}

function resolveUnregisterPath(options: CompanionTunnelWorkerOptions): string | null {
  return options.unregisterPath ?? null;
}

export function buildCompanionPayload(
  options: CompanionTunnelWorkerOptions,
): Record<string, unknown> {
  return {
    ...options.bridgeScope,
    local_base_url: normalizeBaseUrl(options.localBaseUrl),
    ...(options.launchUrl ? { launch_url: options.launchUrl } : {}),
  };
}

async function registerCompanion(
  options: CompanionTunnelWorkerOptions,
): Promise<{ wsUrl: string }> {
  const registerPath = resolveRegisterPath(options);
  let response: Response;
  try {
    response = await fetch(`${normalizeBaseUrl(options.serverBaseUrl)}${registerPath}`, {
      method: 'POST',
      headers: createHeaders(options.serverBaseUrl, options.bearerToken),
      body: JSON.stringify(buildCompanionPayload(options)),
      signal: AbortSignal.timeout(COMPANION_REGISTER_TIMEOUT_MS),
    });
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new Error(
        `${registerPath} timed out after ${COMPANION_REGISTER_TIMEOUT_MS}ms calling ${normalizeBaseUrl(
          options.serverBaseUrl,
        )}${registerPath}`,
      );
    }
    throw error;
  }
  const responseText = await response.text();
  let payload: {
    ok?: boolean;
    data?: { ws_url?: string };
    error?: { code?: string; details?: { retryAfterMs?: unknown } };
  };
  try {
    payload = responseText ? (JSON.parse(responseText) as typeof payload) : {};
  } catch {
    throw new CompanionRegistrationError(
      `Failed to register companion (${response.status}): invalid JSON response: ${formatResponseSnippet(
        responseText,
      )}`,
      isRetryableRegisterFailure(response.status, undefined),
      retryDelayFromResponse(response, {}),
    );
  }
  if (!response.ok || payload.ok !== true || typeof payload.data?.ws_url !== 'string') {
    throw new CompanionRegistrationError(
      `Failed to register companion (${response.status}): ${JSON.stringify(payload)}`,
      isRetryableRegisterFailure(response.status, payload.error?.code),
      retryDelayFromResponse(response, payload),
    );
  }
  return { wsUrl: payload.data.ws_url };
}

function isRetryableRegisterFailure(status: number, code: string | undefined): boolean {
  if (code === 'RATE_LIMITED') return true;
  if (code === 'UNAUTHORIZED' || code === 'INVALID_ARGS' || code === 'SESSION_NOT_FOUND') {
    return false;
  }
  return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
}

function retryDelayFromResponse(
  response: Response,
  payload: { error?: { details?: { retryAfterMs?: unknown } } },
): number | undefined {
  const detailRetryAfter = payload.error?.details?.retryAfterMs;
  if (typeof detailRetryAfter === 'number' && Number.isFinite(detailRetryAfter)) {
    return clampRetryDelay(detailRetryAfter);
  }
  const retryAfter = response.headers.get('retry-after');
  if (!retryAfter) return undefined;
  const seconds = Number(retryAfter);
  if (Number.isFinite(seconds)) {
    return clampRetryDelay(seconds * 1000);
  }
  const retryAt = Date.parse(retryAfter);
  if (Number.isFinite(retryAt)) {
    return clampRetryDelay(retryAt - Date.now());
  }
  return undefined;
}

function clampRetryDelay(delayMs: number): number {
  return Math.max(0, Math.min(COMPANION_REGISTER_MAX_RETRY_DELAY_MS, Math.ceil(delayMs)));
}

function nextRetryDelay(currentDelayMs: number): number {
  return Math.min(currentDelayMs * 2, COMPANION_REGISTER_MAX_RETRY_DELAY_MS);
}

async function unregisterCompanion(options: CompanionTunnelWorkerOptions): Promise<void> {
  const unregisterPath = resolveUnregisterPath(options);
  if (!unregisterPath) return;
  try {
    await fetch(`${normalizeBaseUrl(options.serverBaseUrl)}${unregisterPath}`, {
      method: 'POST',
      headers: createHeaders(options.serverBaseUrl, options.bearerToken),
      body: JSON.stringify(buildCompanionPayload(options)),
      signal: AbortSignal.timeout(2_000),
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
  }
}

async function bufferFromWebSocketData(data: unknown): Promise<Buffer> {
  if (typeof data === 'string') return Buffer.from(data, 'utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  if (typeof Blob !== 'undefined' && data instanceof Blob) {
    return Buffer.from(await data.arrayBuffer());
  }
  return Buffer.from(String(data), 'utf8');
}

async function parseBridgeMessage(event: MessageEvent): Promise<MetroCompanionRequest> {
  const text = (await bufferFromWebSocketData(event.data)).toString('utf8');
  return JSON.parse(text) as MetroCompanionRequest;
}

function toUpstreamWebSocketUrl(localBaseUrl: string, requestPath: string): string {
  const upstream = new URL(requestPath, `${normalizeBaseUrl(localBaseUrl)}/`);
  upstream.protocol = upstream.protocol === 'https:' ? 'wss:' : 'ws:';
  return upstream.toString();
}

/**
 * The only code shape `WebSocket.close` may be handed: 1000, or the 3000-4999 range RFC 6455 keeps
 * for this program's own use (3000-3999 for libraries and applications, 4000-4999 private). Any
 * other code, including the 1001-1015 range and a missing one, leaves as 3001 so the close lands
 * instead of being refused by the client.
 */
function normalizeCloseCode(code: number | undefined): number {
  if (typeof code !== 'number' || !Number.isInteger(code)) return 3001;
  if (code === 1000) return code;
  if (code >= 3000 && code <= 4999) return code;
  return 3001;
}

function sendJson(socket: WebSocket, payload: MetroTunnelResponseMessage): void {
  if (socket.readyState !== WS_READY_STATE_OPEN) return;
  socket.send(JSON.stringify(payload));
}

async function waitForSocketOpen(socket: WebSocket, label: string): Promise<void> {
  if (socket.readyState === WS_READY_STATE_OPEN) return;
  await new Promise<void>((resolve, reject) => {
    const handleOpen = () => {
      cleanup();
      resolve();
    };
    const handleError = () => {
      cleanup();
      reject(new Error(`${label} WebSocket failed before opening.`));
    };
    const handleClose = () => {
      cleanup();
      reject(new Error(`${label} WebSocket closed before opening.`));
    };
    const cleanup = () => {
      socket.removeEventListener('open', handleOpen);
      socket.removeEventListener('error', handleError);
      socket.removeEventListener('close', handleClose);
    };
    socket.addEventListener('open', handleOpen, { once: true });
    socket.addEventListener('error', handleError, { once: true });
    socket.addEventListener('close', handleClose, { once: true });
  });
}

async function waitForSocketShutdown(socket: WebSocket): Promise<void> {
  if (socket.readyState >= WebSocket.CLOSING) return;
  await new Promise<void>((resolve) => {
    const finish = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => {
      socket.removeEventListener('close', finish);
      socket.removeEventListener('error', finish);
    };
    socket.addEventListener('close', finish, { once: true });
    socket.addEventListener('error', finish, { once: true });
    if (socket.readyState >= WebSocket.CLOSING) {
      finish();
    }
  });
}

/** Closes one socket with the only code a client may send, ignoring shutdown races. */
function closeSocketQuietly(socket: WebSocket, code: number | undefined, reason: string): void {
  try {
    socket.close(normalizeCloseCode(code), reason);
  } catch {
    // ignore shutdown races
  }
}

function shouldKeepWorkerRunning(options: CompanionTunnelWorkerOptions): boolean {
  return !options.statePath || fs.existsSync(options.statePath);
}

async function handleBridgeHttpRequest(
  generation: BridgeGeneration,
  message: Extract<MetroCompanionRequest, { type: 'http-request' }>,
  options: CompanionTunnelWorkerOptions,
): Promise<void> {
  if (generation.closed) return;
  try {
    const response = await fetch(
      new URL(message.path, `${normalizeBaseUrl(options.localBaseUrl)}/`),
      {
        method: message.method,
        signal: generation.lifetime.signal,
        headers: message.headers,
        ...(message.bodyBase64 ? { body: Buffer.from(message.bodyBase64, 'base64') } : {}),
      },
    );
    if (generation.closed) return;
    const body = Buffer.from(await response.arrayBuffer());
    if (generation.closed) return;
    sendJson(generation.bridgeSocket, {
      type: 'http-response',
      requestId: message.requestId,
      status: response.status,
      headers: Object.fromEntries(response.headers.entries()),
      ...(body.length > 0 ? { bodyBase64: body.toString('base64') } : {}),
    });
  } catch (error) {
    if (generation.closed) return;
    sendJson(generation.bridgeSocket, {
      type: 'http-error',
      requestId: message.requestId,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

async function handleBridgeWebSocketOpen(
  generation: BridgeGeneration,
  message: Extract<MetroCompanionRequest, { type: 'ws-open' }>,
  options: CompanionTunnelWorkerOptions,
): Promise<void> {
  if (generation.closed) return;
  const previousSocket = generation.upstreamSockets.get(message.streamId);
  const upstreamSocket = new WebSocket(toUpstreamWebSocketUrl(options.localBaseUrl, message.path));
  generation.upstreamSockets.set(message.streamId, upstreamSocket);
  if (previousSocket) {
    closeSocketQuietly(previousSocket, 1012, 'stream replaced');
  }
  upstreamSocket.binaryType = 'arraybuffer';
  let opened = false;
  let terminalNotified = false;
  const ownsStream = () =>
    !generation.closed && generation.upstreamSockets.get(message.streamId) === upstreamSocket;
  upstreamSocket.addEventListener('message', (event) => {
    void (async () => {
      if (!opened || !ownsStream()) return;
      const payload = await bufferFromWebSocketData(event.data);
      if (!opened || !ownsStream()) return;
      sendJson(generation.bridgeSocket, {
        type: 'ws-frame',
        streamId: message.streamId,
        dataBase64: payload.toString('base64'),
        binary: typeof event.data !== 'string',
      });
    })().catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
    });
  });
  upstreamSocket.addEventListener('close', (event) => {
    if (!ownsStream()) return;
    if (!opened) return;
    generation.upstreamSockets.delete(message.streamId);
    if (terminalNotified) return;
    terminalNotified = true;
    sendJson(generation.bridgeSocket, {
      type: 'ws-close',
      streamId: message.streamId,
      code: event.code,
      reason: event.reason,
    });
  });
  upstreamSocket.addEventListener('error', () => {
    if (!opened || !ownsStream() || terminalNotified) return;
    terminalNotified = true;
    sendJson(generation.bridgeSocket, {
      type: 'ws-close',
      streamId: message.streamId,
      code: 1011,
      reason: 'Upstream WebSocket error.',
    });
  });
  try {
    await waitForSocketOpen(upstreamSocket, 'Upstream');
    if (!ownsStream()) {
      closeSocketQuietly(upstreamSocket, 1012, 'bridge disconnected');
      return;
    }
    opened = true;
    sendJson(generation.bridgeSocket, {
      type: 'ws-open-result',
      streamId: message.streamId,
      success: true,
      headers: {},
    });
  } catch (error) {
    const stillOwnsStream = ownsStream();
    if (stillOwnsStream) generation.upstreamSockets.delete(message.streamId);
    closeSocketQuietly(upstreamSocket, 1011, 'open failed');
    if (!stillOwnsStream) return;
    sendJson(generation.bridgeSocket, {
      type: 'ws-open-result',
      streamId: message.streamId,
      success: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function handleBridgeWebSocketFrame(
  generation: BridgeGeneration,
  message: Extract<MetroCompanionRequest, { type: 'ws-frame' }>,
): void {
  if (generation.closed) return;
  const upstreamSocket = generation.upstreamSockets.get(message.streamId);
  if (!upstreamSocket || upstreamSocket.readyState !== WS_READY_STATE_OPEN) return;
  const payload = Buffer.from(message.dataBase64, 'base64');
  if (generation.closed || generation.upstreamSockets.get(message.streamId) !== upstreamSocket)
    return;
  upstreamSocket.send(message.binary ? payload : payload.toString('utf8'));
}

function handleBridgeWebSocketClose(
  generation: BridgeGeneration,
  message: Extract<MetroCompanionRequest, { type: 'ws-close' }>,
): void {
  if (generation.closed) return;
  const upstreamSocket = generation.upstreamSockets.get(message.streamId);
  if (!upstreamSocket) return;
  if (generation.upstreamSockets.get(message.streamId) !== upstreamSocket) return;
  closeSocketQuietly(upstreamSocket, message.code, message.reason ?? 'bridge requested close');
}

async function handleBridgeMessage(
  generation: BridgeGeneration,
  message: MetroCompanionRequest,
  options: CompanionTunnelWorkerOptions,
): Promise<void> {
  if (generation.closed) return;
  switch (message.type) {
    case 'ping': {
      sendJson(generation.bridgeSocket, { type: 'pong', timestamp: message.timestamp });
      return;
    }
    case 'http-request': {
      await handleBridgeHttpRequest(generation, message, options);
      return;
    }
    case 'ws-open': {
      await handleBridgeWebSocketOpen(generation, message, options);
      return;
    }
    case 'ws-frame': {
      handleBridgeWebSocketFrame(generation, message);
      return;
    }
    case 'ws-close': {
      handleBridgeWebSocketClose(generation, message);
      return;
    }
  }
}

type BridgeGeneration = {
  bridgeSocket: WebSocket;
  readonly closed: boolean;
  readonly lifetime: AbortController;
  upstreamSockets: Map<string, WebSocket>;
};

function createBridgeGeneration(bridgeSocket: WebSocket): BridgeGeneration {
  const lifetime = new AbortController();
  return {
    bridgeSocket,
    lifetime,
    get closed() {
      return lifetime.signal.aborted;
    },
    upstreamSockets: new Map(),
  };
}

function closeBridgeGeneration(generation: BridgeGeneration): void {
  if (generation.closed) return;
  generation.lifetime.abort();
  for (const socket of generation.upstreamSockets.values()) {
    closeSocketQuietly(socket, 1012, 'bridge disconnected');
  }
  generation.upstreamSockets.clear();
}

type CompanionWorkerState = {
  shutdownRequested: boolean;
  activeBridgeSocket: WebSocket | null;
  activeBridgeGeneration: BridgeGeneration | null;
  activeRegistrationComplete: boolean;
  shutdownRequestedPromise: Promise<void>;
  unregisterActiveRegistration: () => Promise<void>;
};

async function runRegisteredBridgeConnection(
  options: CompanionTunnelWorkerOptions,
  registration: { wsUrl: string },
  state: CompanionWorkerState,
): Promise<'stop' | 'immediate-reconnect' | 'reconnect'> {
  state.activeRegistrationComplete = true;
  if (state.shutdownRequested || !shouldKeepWorkerRunning(options)) {
    await state.unregisterActiveRegistration();
    return 'stop';
  }

  let bridgeSocket: WebSocket | null = null;
  let generation: BridgeGeneration | null = null;
  let reconnect: 'immediate-reconnect' | 'reconnect' = 'reconnect';
  try {
    const socket = new WebSocket(registration.wsUrl);
    bridgeSocket = socket;
    state.activeBridgeSocket = socket;
    const bridgeGeneration = createBridgeGeneration(socket);
    generation = bridgeGeneration;
    state.activeBridgeGeneration = bridgeGeneration;
    socket.binaryType = 'arraybuffer';
    socket.addEventListener('close', () => closeBridgeGeneration(bridgeGeneration));
    socket.addEventListener('error', () => {
      closeBridgeGeneration(bridgeGeneration);
      closeSocketQuietly(socket, 1011, 'bridge error');
    });

    await waitForSocketOpen(socket, 'Bridge');
    if (bridgeGeneration.closed) {
      reconnect = 'immediate-reconnect';
    } else {
      socket.addEventListener('message', (event) => {
        void (async () => {
          const message = await parseBridgeMessage(event);
          if (bridgeGeneration.closed) return;
          await handleBridgeMessage(bridgeGeneration, message, options);
        })().catch((error) => {
          console.error(error instanceof Error ? error.message : String(error));
        });
      });
      await Promise.race([waitForSocketShutdown(socket), state.shutdownRequestedPromise]);
    }
  } finally {
    if (generation) closeBridgeGeneration(generation);
    if (state.activeBridgeGeneration === generation) state.activeBridgeGeneration = null;
    if (state.activeBridgeSocket === bridgeSocket) state.activeBridgeSocket = null;
    await state.unregisterActiveRegistration();
  }
  return reconnect;
}

async function runRegistrationLoop(
  options: CompanionTunnelWorkerOptions,
  runtime: CompanionTunnelWorkerRuntime,
  state: CompanionWorkerState,
  waitForReconnect: (ms: number) => Promise<void>,
): Promise<void> {
  let registerRetryDelayMs = runtime.reconnectDelayMs ?? COMPANION_TUNNEL_RECONNECT_DELAY_MS;
  while (!state.shutdownRequested && shouldKeepWorkerRunning(options)) {
    let retryDelayOverrideMs: number | undefined;
    try {
      state.activeRegistrationComplete = false;
      const registration = await registerCompanion(options);
      registerRetryDelayMs = runtime.reconnectDelayMs ?? COMPANION_TUNNEL_RECONNECT_DELAY_MS;
      const result = await runRegisteredBridgeConnection(options, registration, state);
      if (result === 'stop') break;
      if (result === 'immediate-reconnect') continue;
    } catch (error) {
      if (state.shutdownRequested || !shouldKeepWorkerRunning(options)) break;
      console.error(error instanceof Error ? error.message : String(error));
      if (error instanceof CompanionRegistrationError && !error.retryable) break;
      retryDelayOverrideMs =
        error instanceof CompanionRegistrationError ? error.retryAfterMs : undefined;
    }
    if (state.shutdownRequested || !shouldKeepWorkerRunning(options)) break;
    const delayMs = retryDelayOverrideMs ?? registerRetryDelayMs;
    if (retryDelayOverrideMs === undefined) {
      registerRetryDelayMs = nextRetryDelay(registerRetryDelayMs);
    }
    await waitForReconnect(delayMs);
  }
}

export async function runCompanionTunnelWorker(
  options: CompanionTunnelWorkerOptions,
  runtime: CompanionTunnelWorkerRuntime = {},
): Promise<void> {
  let resolveShutdownRequested!: () => void;
  const shutdownRequestedPromise = new Promise<void>((resolve) => {
    resolveShutdownRequested = resolve;
  });
  let activeUnregister: Promise<void> | null = null;
  let reconnectTimer: NodeJS.Timeout | null = null;
  let resolveReconnectWait: (() => void) | null = null;
  const exitWorker = () => {
    runtime.exit?.(0);
  };
  const cancelReconnectWait = () => {
    if (!resolveReconnectWait) return;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    const resolve = resolveReconnectWait;
    resolveReconnectWait = null;
    resolve();
  };
  const waitForReconnect = (ms: number) =>
    new Promise<void>((resolve) => {
      resolveReconnectWait = resolve;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        resolveReconnectWait = null;
        resolve();
      }, ms);
    });
  const unregisterActiveRegistration = async () => {
    if (!state.activeRegistrationComplete && !activeUnregister) return;
    activeUnregister ??= unregisterCompanion(options).finally(() => {
      state.activeRegistrationComplete = false;
      activeUnregister = null;
    });
    await activeUnregister;
  };
  const state: CompanionWorkerState = {
    shutdownRequested: false,
    activeBridgeSocket: null,
    activeBridgeGeneration: null,
    activeRegistrationComplete: false,
    shutdownRequestedPromise,
    unregisterActiveRegistration,
  };
  const requestShutdown = () => {
    if (state.shutdownRequested) return;
    state.shutdownRequested = true;
    cancelReconnectWait();
    resolveShutdownRequested();
    if (state.activeRegistrationComplete) {
      void unregisterActiveRegistration().finally(exitWorker);
    }
    if (state.activeBridgeGeneration) {
      closeBridgeGeneration(state.activeBridgeGeneration);
    }
    if (state.activeBridgeSocket) {
      closeSocketQuietly(state.activeBridgeSocket, 1000, 'companion stopping');
    }
    if (runtime.exit) {
      setTimeout(exitWorker, 900).unref();
    }
  };
  if (runtime.registerProcessSignals) {
    process.once('SIGTERM', requestShutdown);
    process.once('SIGINT', requestShutdown);
  }
  const lifetimeHandle = setInterval(() => {
    if (!shouldKeepWorkerRunning(options)) {
      // Node's built-in WebSocket client does not expose a force-close API. If the peer never
      // answers the close handshake, a detached worker can linger indefinitely, so lease expiry
      // uses a hard exit to guarantee teardown.
      requestShutdown();
      exitWorker();
    }
  }, runtime.leaseCheckIntervalMs ?? COMPANION_TUNNEL_LEASE_CHECK_INTERVAL_MS);
  lifetimeHandle.unref();
  try {
    await runRegistrationLoop(options, runtime, state, waitForReconnect);
  } finally {
    cancelReconnectWait();
    clearInterval(lifetimeHandle);
    if (runtime.registerProcessSignals) {
      process.off('SIGTERM', requestShutdown);
      process.off('SIGINT', requestShutdown);
    }
  }
}

function readWorkerOptions(
  argv: string[],
  env: NodeJS.ProcessEnv,
): CompanionTunnelWorkerOptions | null {
  const commandArg = argv[0];
  if (commandArg !== METRO_COMPANION_RUN_ARG) return null;
  const serverBaseUrl = env[ENV_COMPANION_TUNNEL_SERVER_BASE_URL]?.trim();
  const bearerToken = env[ENV_COMPANION_TUNNEL_BEARER_TOKEN]?.trim();
  const localBaseUrl = env[ENV_COMPANION_TUNNEL_LOCAL_BASE_URL]?.trim();
  if (!serverBaseUrl || !bearerToken || !localBaseUrl) {
    throw new MissingCompanionEnvError(
      'Companion tunnel worker is missing required environment configuration.',
    );
  }
  const tenantId = env[ENV_COMPANION_TUNNEL_SCOPE_TENANT_ID]?.trim();
  const runId = env[ENV_COMPANION_TUNNEL_SCOPE_RUN_ID]?.trim();
  const leaseId = env[ENV_COMPANION_TUNNEL_SCOPE_LEASE_ID]?.trim();
  if (!tenantId || !runId || !leaseId) {
    throw new MissingCompanionEnvError(
      'Companion tunnel worker is missing required bridge scope configuration.',
    );
  }
  const registerPath = env[ENV_COMPANION_TUNNEL_REGISTER_PATH]?.trim();
  if (!registerPath) {
    throw new MissingCompanionEnvError(
      'Companion tunnel worker is missing required register path configuration.',
    );
  }
  return {
    serverBaseUrl,
    bearerToken,
    localBaseUrl,
    registerPath,
    bridgeScope: {
      tenantId,
      runId,
      leaseId,
    },
    launchUrl: env[ENV_COMPANION_TUNNEL_LAUNCH_URL]?.trim(),
    statePath: env[ENV_COMPANION_TUNNEL_STATE_PATH]?.trim(),
    unregisterPath: env[ENV_COMPANION_TUNNEL_UNREGISTER_PATH]?.trim(),
  };
}

export async function runCompanionTunnelProcessFromEnv(
  argv: string[],
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const options = readWorkerOptions(argv, env);
  if (!options) return false;
  admitCredentialDestination(options.serverBaseUrl, env);
  await runCompanionTunnelWorker(options, {
    exit: (code) => process.exit(code),
    registerProcessSignals: true,
  });
  return true;
}
