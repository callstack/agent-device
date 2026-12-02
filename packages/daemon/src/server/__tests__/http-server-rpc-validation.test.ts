import type { DaemonResponse } from '@agent-device/kernel/contracts';
import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createDaemonHttpServer } from '../http/http-server.ts';
import type { DaemonRequest } from '../../core/daemon-request.ts';
import {
  cleanupUploadedArtifact,
  trackUploadedArtifact,
} from '../../resources/artifact-tracking.ts';
import { resolveInstallSource } from '../../sessions/install-source-resolution.ts';
import {
  closeLoopbackServer,
  listenOnLoopback,
  mkdtempForTestSync,
  skipWhenLoopbackUnavailable,
} from '@agent-device/test-kit';

type RpcErrorResponse = {
  jsonrpc: string;
  id: unknown;
  error?: {
    code: number;
    message: string;
    data?: { code?: string; details?: { reason?: string; field?: string } };
  };
  result?: unknown;
};

async function withCommandRpcServer(
  run: (
    postRpc: (params: unknown) => Promise<{ status: number; body: RpcErrorResponse }>,
  ) => Promise<void>,
  t: { skip(reason?: string): void },
): Promise<void> {
  if (await skipWhenLoopbackUnavailable(t)) return;

  let handlerCalls = 0;
  const handleRequest = async (_req: DaemonRequest): Promise<DaemonResponse> => {
    handlerCalls += 1;
    return { ok: true, data: { ok: true } };
  };
  const server = await createDaemonHttpServer({
    handleRequest,
    env: process.env,
    cwd: process.cwd(),
  });

  try {
    const port = await listenOnLoopback(server);
    const postRpc = async (params: unknown) => {
      const response = await fetch(`http://127.0.0.1:${port}/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'req-1',
          method: 'agent_device.command',
          params,
        }),
      });
      return { status: response.status, body: (await response.json()) as RpcErrorResponse };
    };
    await run(postRpc);
    // The malformed-input cases below must be rejected at the boundary, never dispatched.
    assert.equal(handlerCalls, 0);
  } finally {
    await closeLoopbackServer(server);
  }
}

test('malformed command params (positionals as string) yield 400 / -32602, not 500 / -32000', async (t) => {
  await withCommandRpcServer(async (postRpc) => {
    const { status, body } = await postRpc({ command: 'devices', positionals: 'not-an-array' });

    assert.equal(status, 400);
    assert.equal(body.error?.code, -32602);
    assert.notEqual(body.error?.code, -32000);
    assert.equal(body.error?.data?.code, 'INVALID_ARGS');
    assert.ok(body.error?.message.startsWith('Invalid params:'), body.error?.message);
    // The internal schema path sigil must not leak onto the wire.
    assert.ok(!body.error?.message.includes('$.'), body.error?.message);
  }, t);
});

test('malformed command params (command as number) yield 400 / -32602', async (t) => {
  await withCommandRpcServer(async (postRpc) => {
    const { status, body } = await postRpc({ command: 42 });

    assert.equal(status, 400);
    assert.equal(body.error?.code, -32602);
    assert.equal(body.error?.data?.code, 'INVALID_ARGS');
  }, t);
});

// `DaemonRequest.internal` carries semantics-affecting bits stamped inside the
// daemon — `replayPlanStep` controls recording provenance and
// `observationOnly` suppresses snapshot ref issuance for daemon-composed
// Maestro reads. Two independent allowlists keep both unreachable from the
// HTTP wire: `commandRpcParamsSchema` projects only its eight named fields, and
// `toDaemonRequest` then builds the request field by field. Both would have to
// regress for a caller to stamp these semantics; this pins the resulting
// boundary contract so neither drifts silently.
test('the rpc boundary never accepts internal request fields from the wire', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;

  const received: DaemonRequest[] = [];
  const handleRequest = async (req: DaemonRequest): Promise<DaemonResponse> => {
    received.push(req);
    return { ok: true, data: { ok: true } };
  };
  const server = await createDaemonHttpServer({
    handleRequest,
    env: process.env,
    cwd: process.cwd(),
  });

  try {
    const port = await listenOnLoopback(server);
    const response = await fetch(`http://127.0.0.1:${port}/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'req-1',
        method: 'agent_device.command',
        params: {
          session: 'agent-a',
          command: 'snapshot',
          positionals: [],
          internal: {
            principal: 'attested',
            admittedArtifactScope: {
              principal: 'attested',
              owner: { tenantId: 'forged', leaseVerifier: 'forged' },
            },
            observationOnly: true,
            replayPlanStep: true,
            replayTargetGuard: { ref: '@e1' },
          },
        },
      }),
    });

    assert.equal(response.status, 200);
    assert.equal(received.length, 1);
    assert.deepEqual(
      received[0]?.internal,
      { principal: 'local' },
      'a wire-supplied `internal` must never reach the daemon request',
    );
  } finally {
    await closeLoopbackServer(server);
  }
});

async function withInstallFromSourceRpcServer(
  run: (
    post: (source: unknown) => Promise<{
      status: number;
      body: RpcErrorResponse;
      dispatched: DaemonRequest[];
    }>,
  ) => Promise<void>,
  t: { skip(reason?: string): void },
  env?: NodeJS.ProcessEnv,
): Promise<void> {
  if (await skipWhenLoopbackUnavailable(t)) return;

  const dispatched: DaemonRequest[] = [];
  const handleRequest = async (req: DaemonRequest): Promise<DaemonResponse> => {
    dispatched.push(req);
    return { ok: true, data: { ok: true } };
  };
  const server = await createDaemonHttpServer({
    handleRequest,
    env: env ?? process.env,
    cwd: process.cwd(),
  });

  try {
    const port = await listenOnLoopback(server);
    const post = async (source: unknown) => {
      const response = await fetch(`http://127.0.0.1:${port}/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'req-1',
          method: 'agent_device.install_from_source',
          params: { platform: 'android', source },
        }),
      });
      return {
        status: response.status,
        body: (await response.json()) as RpcErrorResponse,
        dispatched,
      };
    };
    await run(post);
  } finally {
    await closeLoopbackServer(server);
  }
}

test('install_from_source rejects a host path source at the rpc boundary', async (t) => {
  await withInstallFromSourceRpcServer(async (post) => {
    const { status, body, dispatched } = await post({ kind: 'path', path: '/etc/passwd' });

    assert.equal(status, 400);
    assert.equal(body.error?.code, -32602);
    assert.equal(body.error?.data?.code, 'INVALID_ARGS');
    assert.equal(dispatched.length, 0, 'a host path source must never reach the handler');
  }, t);
});

test('install_from_source still admits url sources', async (t) => {
  await withInstallFromSourceRpcServer(async (post) => {
    const { status, dispatched } = await post({ kind: 'url', url: 'https://example.com/app.apk' });

    assert.equal(status, 200);
    assert.equal(dispatched.length, 1);
    assert.deepEqual(dispatched[0]?.meta?.installSource, {
      kind: 'url',
      url: 'https://example.com/app.apk',
    });
  }, t);
});

test('remote HTTP rejects host path install sources in the command RPC used by the CLI', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;

  const root = mkdtempForTestSync('agent-device-http-command-path-default-');
  const hookPath = writeAllowingAuthHook(root);
  let handlerCalls = 0;
  const server = await createDaemonHttpServer({
    env: remoteHttpEnvironment(hookPath),
    handleRequest: async (): Promise<DaemonResponse> => {
      handlerCalls += 1;
      return { ok: true, data: {} };
    },
    cwd: process.cwd(),
  });

  try {
    const port = await listenOnLoopback(server);
    const response = await postCommandRpc(port, {
      command: 'install_source',
      positionals: [],
      flags: { platform: 'android' },
      meta: {
        installSource: { kind: 'path', path: path.join(root, 'app.apk') },
      },
    });
    assert.equal(response.status, 400);
    assert.equal(response.body.error?.code, -32602);
    assert.equal(response.body.error?.data?.code, 'INVALID_ARGS');
    assert.deepEqual(
      {
        reason: response.body.error?.data?.details?.reason,
        field: response.body.error?.data?.details?.field,
      },
      { reason: 'REMOTE_HOST_INPUT_DENIED', field: 'installSource' },
    );
    assert.equal(handlerCalls, 0);
  } finally {
    await closeLoopbackServer(server);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('remote HTTP accepts an uploaded path artifact without resolving the client path', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;

  const root = mkdtempForTestSync('agent-device-http-uploaded-path-');
  const artifactPath = path.join(root, 'uploaded.apk');
  fs.writeFileSync(artifactPath, 'uploaded');
  const uploadedArtifactId = trackUploadedArtifact({
    owner: { tenantId: undefined, leaseVerifier: null },
    artifactPath,
    tempDir: root,
  });
  const hookPath = writeAllowingAuthHook(root);
  const received: DaemonRequest[] = [];
  const server = await createDaemonHttpServer({
    env: remoteHttpEnvironment(hookPath),
    handleRequest: async (request): Promise<DaemonResponse> => {
      received.push(request);
      const resolved = resolveInstallSource(request, { tenantId: undefined, leaseVerifier: null });
      try {
        assert.equal(resolved.source.kind, 'path');
        assert.equal(resolved.source.path, artifactPath);
      } finally {
        resolved.cleanup();
      }
      return { ok: true, data: {} };
    },
    cwd: process.cwd(),
  });

  try {
    const port = await listenOnLoopback(server);
    const response = await postCommandRpc(port, {
      command: 'install_source',
      positionals: [],
      flags: { platform: 'android' },
      meta: {
        installSource: { kind: 'path', path: '/etc/hosts' },
        uploadedArtifactId,
      },
    });
    assert.equal(response.status, 200);
    assert.equal(received.length, 1);
  } finally {
    await closeLoopbackServer(server);
    cleanupUploadedArtifact(uploadedArtifactId);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('local command RPC keeps host paths unrestricted', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  const received: DaemonRequest[] = [];
  const server = await createDaemonHttpServer({
    env: localHttpEnvironment(),
    handleRequest: async (request): Promise<DaemonResponse> => {
      received.push(request);
      return { ok: true, data: {} };
    },
    cwd: process.cwd(),
  });

  try {
    const port = await listenOnLoopback(server);
    const response = await postCommandRpc(port, {
      session: 'agent-a',
      command: 'install_source',
      positionals: [],
      flags: { platform: 'android' },
      meta: { installSource: { kind: 'path', path: '/tmp/local.apk' } },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(received[0]?.meta?.installSource, {
      kind: 'path',
      path: '/tmp/local.apk',
    });
    assert.deepEqual(received[0]?.internal, { principal: 'local' });
  } finally {
    await closeLoopbackServer(server);
  }
});

test.for([
  ['omitted', {}, 'default', true],
  ['blank', { session: '  ' }, '  ', true],
  ['named', { session: 'agent-a' }, 'agent-a', undefined],
] as const)(
  'install_from_source records a session that is %s',
  async ([_label, session, resolvedSession, sessionOmitted], t) => {
    if (await skipWhenLoopbackUnavailable(t)) return;

    const received: DaemonRequest[] = [];
    const server = await createDaemonHttpServer({
      handleRequest: async (req) => {
        received.push(req);
        return { ok: true, data: {} };
      },
      env: process.env,
      cwd: process.cwd(),
    });

    try {
      const port = await listenOnLoopback(server);
      await fetch(`http://127.0.0.1:${port}/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'req-1',
          method: 'agent_device.install_from_source',
          params: {
            ...session,
            platform: 'android',
            source: { kind: 'url', url: 'https://example.com/app.apk' },
          },
        }),
      });
      assert.equal(received.length, 1);
      assert.equal(received[0]?.session, resolvedSession);
      assert.equal(received[0]?.internal?.sessionOmitted, sessionOmitted);
    } finally {
      await closeLoopbackServer(server);
    }
  },
);

test('install_from_source takes the first string alias as its label and keeps every other value as a claim', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;

  const received: DaemonRequest[] = [];
  const server = await createDaemonHttpServer({
    handleRequest: async (req) => {
      received.push(req);
      return { ok: true, data: {} };
    },
    env: {},
    cwd: process.cwd(),
  });

  try {
    const port = await listenOnLoopback(server);
    await fetch(`http://127.0.0.1:${port}/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'req-1',
        method: 'agent_device.install_from_source',
        params: {
          session: 'agent-a',
          platform: 'android',
          source: { kind: 'url', url: 'https://example.com/app.apk' },
          tenantId: 5,
          tenant: 'tenant-a',
          leaseProvider: null,
          provider: 'proxy',
          runId: null,
        },
      }),
    });
    assert.equal(received[0]?.meta?.tenantId, 'tenant-a');
    assert.equal(received[0]?.meta?.leaseProvider, 'proxy');
    assert.deepEqual(received[0]?.internal?.displacedLeaseClaims, {
      tenantId: [5],
      leaseProvider: [null],
      runId: [null],
    });
  } finally {
    await closeLoopbackServer(server);
  }
});

test('lease.allocate forwards retainOnClose to the handler as lease meta', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  const received: DaemonRequest[] = [];
  const server = await createDaemonHttpServer({
    handleRequest: async (request): Promise<DaemonResponse> => {
      received.push(request);
      return { ok: true, data: {} };
    },
    env: process.env,
    cwd: process.cwd(),
  });
  try {
    const port = await listenOnLoopback(server);
    for (const retainOnClose of [true, undefined]) {
      const response = await fetch(`http://127.0.0.1:${port}/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'req-1',
          method: 'agent_device.lease.allocate',
          params: { tenantId: 'tenant-a', runId: 'run-1', retainOnClose },
        }),
      });
      assert.equal(response.status, 200);
    }
    assert.deepEqual(
      received.map((request) => request.meta?.leaseRetainOnClose),
      [true, undefined],
    );
  } finally {
    await closeLoopbackServer(server);
  }
});

test('only local command RPC keeps the client developer dir', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  const root = mkdtempForTestSync('agent-device-http-developer-dir-');
  const params = {
    command: 'devices',
    positionals: [],
    meta: { developerDir: '/Applications/Xcode.app/Contents/Developer' },
  };
  const developerDirSeenBy = async (env: NodeJS.ProcessEnv): Promise<unknown> => {
    const received: DaemonRequest[] = [];
    const server = await createDaemonHttpServer({
      env,
      handleRequest: async (request): Promise<DaemonResponse> => {
        received.push(request);
        return { ok: true, data: {} };
      },
      cwd: process.cwd(),
    });
    try {
      const response = await postCommandRpc(await listenOnLoopback(server), params);
      assert.equal(response.status, 200);
      return received[0]?.meta?.developerDir;
    } finally {
      await closeLoopbackServer(server);
    }
  };

  try {
    assert.equal(
      await developerDirSeenBy(localHttpEnvironment()),
      '/Applications/Xcode.app/Contents/Developer',
    );
    assert.equal(
      await developerDirSeenBy(remoteHttpEnvironment(writeAllowingAuthHook(root))),
      undefined,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('only local lease allocation RPC keeps the provider credential fingerprint', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  const root = mkdtempForTestSync('agent-device-http-provider-credentials-');
  const fingerprintSeenBy = async (env: NodeJS.ProcessEnv): Promise<unknown> => {
    const received: DaemonRequest[] = [];
    const server = await createDaemonHttpServer({
      env,
      handleRequest: async (request): Promise<DaemonResponse> => {
        received.push(request);
        return { ok: true, data: {} };
      },
      cwd: process.cwd(),
    });
    try {
      const response = await fetch(`http://127.0.0.1:${await listenOnLoopback(server)}/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'lease-allocate-fingerprint',
          method: 'agent_device.lease.allocate',
          params: {
            tenantId: 'tenant-test',
            runId: 'run-a',
            backend: 'ios-instance',
            provider: 'limrun',
            providerCredentialFingerprint: 'v1:0123456789abcdef',
          },
        }),
      });
      assert.equal(response.status, 200);
      assert.equal(received[0]?.command, 'lease_allocate');
      return received[0]?.meta?.providerCredentialFingerprint;
    } finally {
      await closeLoopbackServer(server);
    }
  };

  try {
    assert.equal(await fingerprintSeenBy(localHttpEnvironment()), 'v1:0123456789abcdef');
    assert.equal(
      await fingerprintSeenBy(remoteHttpEnvironment(writeAllowingAuthHook(root))),
      undefined,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function writeAllowingAuthHook(root: string): string {
  const hookPath = path.join(root, 'auth-hook.mjs');
  fs.writeFileSync(hookPath, "export default () => ({ tenantId: 'tenant-test' });\n");
  return hookPath;
}

function remoteHttpEnvironment(hookPath: string): NodeJS.ProcessEnv {
  const env = localHttpEnvironment();
  env.AGENT_DEVICE_HTTP_AUTH_HOOK = hookPath;
  return env;
}

function localHttpEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.AGENT_DEVICE_HTTP_AUTH_HOOK;
  delete env.AGENT_DEVICE_HTTP_AUTH_EXPORT;
  return env;
}

async function postCommandRpc(
  port: number,
  params: Record<string, unknown>,
): Promise<{ status: number; body: RpcErrorResponse }> {
  const response = await fetch(`http://127.0.0.1:${port}/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'command-install-source',
      method: 'agent_device.command',
      params,
    }),
  });
  return { status: response.status, body: (await response.json()) as RpcErrorResponse };
}

test.for(['install_from_source', 'release_materialized_paths'])(
  '%s validates every backend alias before dispatch',
  async (method, t) => {
    if (await skipWhenLoopbackUnavailable(t)) return;
    let dispatched = 0;
    const server = await createDaemonHttpServer({
      cwd: process.cwd(),
      env: {},
      handleRequest: async () => {
        dispatched++;
        return { ok: true };
      },
    });
    try {
      const port = await listenOnLoopback(server);
      for (const backend of ['not-a-backend', 42]) {
        const response = await fetch(`http://127.0.0.1:${port}/rpc`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: method,
            method: `agent_device.${method}`,
            params: {
              platform: 'android',
              source: { kind: 'url', url: 'https://example.com/app.apk' },
              materializationId: 'retained-output',
              backend,
              leaseBackend: 'android-instance',
            },
          }),
        });
        const body = (await response.json()) as RpcErrorResponse;
        assert.equal(response.status, 400);
        assert.equal(body.error?.data?.code, 'INVALID_ARGS');
      }
      assert.equal(dispatched, 0);
    } finally {
      await closeLoopbackServer(server);
    }
  },
);
