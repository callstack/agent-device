/**
 * Planted-red proofs: does the gate actually catch each class of wire break?
 * (#1432, review P1.)
 *
 * The ledger and closure tests prove the manifest describes today's source.
 * They cannot prove the manifest describes the RIGHT source — a gate can list
 * 117 declarations, pass every check, and still miss the seam that breaks a
 * skewed peer. So each case below mutates one real listed declaration the way
 * a real break would, and asserts the digest moves.
 *
 * Two guards keep these from going vacuous, which is the standing failure mode
 * for regression tests here (AGENTS.md: "a green check is evidence only once
 * you have seen it red"):
 *
 * 1. every mutation must actually change the source it is applied to, so a
 *    renamed field silently turning the replacement into a no-op fails loudly
 *    rather than passing on an unmutated digest;
 * 2. the unmutated digest must equal the ledger's, so the case is pinned to
 *    the declaration the gate really watches rather than to a stale copy.
 *
 * They run against source text in memory. Nothing on disk is modified.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { isExternalWireSpecifier, WIRE_CLOSURE_WAIVERS } from './closure-policy.ts';
import { findClosureGaps } from './closure.ts';
import { digestDeclaration, replaceInDeclaration } from './declaration-digest.ts';
import { readWireLedger } from './ledger.ts';
import { WIRE_DECLARATIONS, wireDeclarationKey } from './surface.ts';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');
const ledger = readWireLedger(repoRoot);

function readSource(file: string): string {
  return fs.readFileSync(path.join(repoRoot, file), 'utf8');
}

type WireMutation = {
  /** The ADR 0006 break class this case stands for. */
  breakClass: string;
  file: string;
  name: string;
  /** Substring to replace, and what a real break would replace it with. */
  from: string;
  to: string;
};

const MUTATIONS: readonly WireMutation[] = [
  {
    breakClass: 'upload control: Fetch drops authentication headers and the JSON body',
    file: 'packages/remote/src/upload-client.ts',
    name: 'requestUploadControl',
    from: 'headers: uploadControlHeaders(options),',
    to: '',
  },
  {
    breakClass: 'upload ticket: the response wrapper drops the configured origin',
    file: 'packages/proxy/src/daemon-proxy.ts',
    name: 'rewrittenUploadPreflightResponse',
    from: 'text, request, uploadHeaders, publicOrigin',
    to: 'text, request, uploadHeaders, undefined',
  },
  {
    breakClass: 'upload origin: socket TLS is ignored',
    file: 'packages/contracts/src/daemon-http.ts',
    name: 'resolveHttpRequestBaseUrl',
    from: "secure ? 'https' : 'http'",
    to: "'http'",
  },
  {
    breakClass: 'upload origin: a configured non-HTTP scheme is accepted',
    file: 'packages/contracts/src/daemon-http.ts',
    name: 'normalizeDaemonPublicOrigin',
    from: '^https?:',
    to: '^(?:https?|ftp):',
  },
  {
    breakClass: 'HTTP ingress: network-path request targets are accepted',
    file: 'packages/contracts/src/daemon-http.ts',
    name: 'nodeHttpRequestUrl',
    from: "target.startsWith('//')",
    to: 'false',
  },
  {
    breakClass: 'HTTP ingress: control characters are accepted',
    file: 'packages/contracts/src/daemon-http.ts',
    name: 'containsInvalidHttpUrlCharacter',
    from: 'code <= 32',
    to: 'code < 0',
  },
  {
    breakClass: 'upload ticket: configured public origin is ignored',
    file: 'packages/proxy/src/daemon-proxy.ts',
    name: 'rewriteUploadDirectUrl',
    from: 'publicOrigin ?? requestUrl.origin',
    to: 'requestUrl.origin',
  },
  {
    breakClass: 'upload ticket: the direct-upload field is renamed',
    file: 'packages/proxy/src/daemon-proxy.ts',
    name: 'rewriteUploadPreflightResponse',
    from: '    upload: {',
    to: '    renamedUpload: {',
  },
  {
    breakClass: 'request metadata: the device pin field is removed',
    file: 'packages/contracts/src/daemon-wire-request.ts',
    name: 'DaemonWireRequestMeta',
    from: '  devicePin?: DevicePin;',
    to: '',
  },
  {
    breakClass: 'instance refusal: the daemon drops the mismatch response header',
    file: 'packages/daemon/src/server/http/http-instance-precondition.ts',
    name: 'refuseStaleDaemonInstance',
    from: "res.setHeader(DAEMON_HTTP_INSTANCE_MISMATCH_HEADER, 'true');",
    to: '',
  },
  {
    breakClass: 'instance refusal: the proxy drops the mismatch response header',
    file: 'packages/proxy/src/daemon-proxy.ts',
    name: 'sendInstanceMismatch',
    from: "{ status: 409, headers: { [DAEMON_HTTP_INSTANCE_MISMATCH_HEADER]: 'true' } }",
    to: '{ status: 409 }',
  },
  {
    breakClass: 'instance refusal: the shared RPC error code changes',
    file: 'packages/contracts/src/daemon-http.ts',
    name: 'buildDaemonInstanceMismatchRpcResponse',
    from: 'code: -32001',
    to: 'code: -32002',
  },
  {
    breakClass: 'method naming: a released client keeps sending the old method name',
    file: 'packages/daemon/src/server/http/http-rpc-methods.ts',
    name: 'COMMAND_RPC_METHODS',
    from: "'agent-device.command'",
    to: "'agent-device.cmd'",
  },
  {
    breakClass: 'method naming: the lease method table drops a released alias',
    file: 'packages/daemon/src/server/http/http-rpc-methods.ts',
    name: 'LEASE_RPC_METHOD_TO_COMMAND',
    from: "'agent-device.lease.allocate': 'lease_allocate',",
    to: '',
  },
  {
    breakClass: 'session intake: an unnamed request stops being marked as unnamed',
    file: 'packages/daemon/src/core/request-session-intake.ts',
    name: 'resolveRequestSessionAtIntake',
    from: 'internal: { sessionOmitted: true }',
    to: 'internal: {}',
  },
  {
    breakClass: 'response serialization: the RPC envelope stops being newline-framed',
    file: 'packages/daemon-contracts/src/request-progress-protocol.ts',
    name: 'serializeDaemonRpcResponseEnvelope',
    from: '}\\n`',
    to: '}`',
  },
  {
    breakClass: 'response parsing: the client narrows what a daemon may return',
    file: 'packages/daemon-client/src/daemon-client-rpc.ts',
    name: 'parseDaemonHttpResponseBody',
    from: 'error?: { message?: string; data?: Record<string, unknown> }',
    to: 'error?: { message: string }',
  },
  {
    breakClass: 'auth projection: the header a released client authenticates with is dropped',
    file: 'packages/daemon/src/server/http/http-authorization.ts',
    name: 'resolveToken',
    from: "typeof headers['x-agent-device-token'] === 'string'",
    to: 'false',
  },
  {
    breakClass: 'auth projection: the client stops sending the bearer form',
    file: 'packages/contracts/src/daemon-http.ts',
    name: 'buildDaemonHttpAuthHeaders',
    from: 'authorization: `Bearer ${normalizedToken}`,',
    to: '',
  },
  {
    breakClass: 'upload ticket shape: a required preflight field is renamed',
    file: 'packages/daemon/src/server/resumable-upload.ts',
    name: 'BeginResumableUploadOptions',
    from: 'sha256: string;',
    to: 'checksum: string;',
  },
  {
    breakClass: 'upload ticket shape: the preflight body parser requires a new field',
    file: 'packages/daemon/src/server/upload-http.ts',
    name: 'readUploadPreflightBody',
    from: "readRequiredText(record, 'uploadAttemptId')",
    to: "readRequiredText(record, 'attemptId')",
  },
  {
    breakClass: '308 framing: resumable upload stops signalling continuation',
    file: 'packages/daemon/src/server/upload-http.ts',
    name: 'handleResumableUpload',
    from: 'res.statusCode = 308;',
    to: 'res.statusCode = 200;',
  },
  {
    breakClass: 'artifact framing: the direct-upload route prefix moves',
    file: 'packages/daemon/src/server/upload-http.ts',
    name: 'DIRECT_UPLOAD_PATH_PREFIX',
    from: "'/upload/direct/'",
    to: "'/uploads/direct/'",
  },
  {
    breakClass: 'artifact framing: the artifact inventory route stops answering its released path',
    file: 'packages/daemon/src/server/downloadable-artifact-http.ts',
    name: 'resolveDownloadableArtifactHttpRoute',
    from: "pathname === '/artifacts' || pathname === '/artifacts/'",
    to: "pathname === '/artifacts'",
  },
  {
    breakClass: 'REST error framing: a released status mapping changes',
    file: 'packages/daemon/src/server/http-errors.ts',
    name: 'statusCodeForNormalizedError',
    from: 'INVALID_ARGS',
    to: 'BAD_ARGS',
  },
  {
    breakClass: 'progress framing: the envelope discriminant is renamed',
    file: 'packages/daemon-contracts/src/request-progress-protocol.ts',
    name: 'DaemonProgressEnvelope',
    from: "type: 'progress';",
    to: "kind: 'progress';",
  },
  // Consumer half of the auxiliary boundaries. A client-only narrowing here
  // rejects a released daemon's response with no server change at all, which is
  // why claiming "both sides" required these to be listed and proved.
  {
    breakClass: 'health consumer: the client stops reading the advertised protocol version',
    file: 'packages/daemon-client/src/daemon-client-transport.ts',
    name: 'readHealthLink',
    from: "typeof parsed.rpcProtocolVersion === 'number' ? parsed.rpcProtocolVersion : undefined",
    to: 'undefined',
  },
  {
    breakClass: 'health consumer: the mismatch refusal ADR 0006 built is weakened',
    file: 'packages/daemon-client/src/daemon-client-transport.ts',
    name: 'readRemoteDaemonHealth',
    from: 'link.rpcProtocolVersion !== DAEMON_RPC_PROTOCOL_VERSION',
    to: 'false',
  },
  {
    breakClass: 'health consumer: the parsed health shape drops a released field',
    file: 'packages/daemon-client/src/daemon-client-transport.ts',
    name: 'RemoteDaemonHealth',
    from: 'rpcProtocolVersion?: number;',
    to: '',
  },
  {
    breakClass: 'upload consumer: the preflight parser stops accepting a released response',
    file: 'packages/remote/src/upload-client.ts',
    name: 'parseUploadPreflightResult',
    from: "preflight.ok !== true || typeof preflight.uploadId !== 'string'",
    to: 'preflight.ok !== true',
  },
  {
    breakClass: 'upload consumer: the preflight response shape narrows',
    file: 'packages/remote/src/upload-client.ts',
    name: 'UploadPreflightResponse',
    from: 'cacheHit?: boolean;',
    to: '',
  },
  {
    breakClass: 'upload consumer: the legacy/finalize response shape narrows',
    file: 'packages/remote/src/upload-client.ts',
    name: 'UploadResponse',
    from: 'uploadId: string;',
    to: 'id: string;',
  },
  {
    breakClass: 'upload consumer: the finalize request body key is renamed',
    file: 'packages/remote/src/upload-client.ts',
    name: 'finalizeDirectUpload',
    from: 'JSON.stringify({ uploadId: options.uploadId })',
    to: 'JSON.stringify({ id: options.uploadId })',
  },
  {
    breakClass: 'upload consumer: the preflight ticket fields the daemon parses are renamed',
    file: 'packages/remote/src/upload-client-artifact.ts',
    name: 'PreparedUploadArtifact',
    from: 'sha256: string;',
    to: 'checksum: string;',
  },
  {
    breakClass: 'artifact consumer: the download request drops its tenant header',
    file: 'packages/remote/src/artifact-download.ts',
    name: 'requestRemoteArtifact',
    from: '...buildDaemonHttpTenantHeaders(params.requestScope?.tenantId),',
    to: '',
  },
  {
    breakClass: 'artifact consumer: the artifact URL the client requests moves',
    file: 'packages/remote/src/daemon-artifacts.ts',
    name: 'buildDaemonArtifactUrl',
    from: 'artifacts/',
    to: 'artifact/',
  },
  // The client half of the resumable 308 contract. Listing the daemon's
  // handleResumableUpload proves it still PRODUCES 308; these prove the client
  // still consumes the released one — which offset headers it accepts, how it
  // reads `Range`, what `Content-Range` a resumed PUT emits, and that 308 is
  // still the status it treats as "continue".
  {
    breakClass: '308 consumer: the client stops accepting a released offset header',
    file: 'packages/remote/src/upload-stream.ts',
    name: 'parseUploadResumeOffset',
    from: "headers['x-upload-offset'] ?? headers['upload-offset']",
    to: "headers['x-upload-offset']",
  },
  {
    breakClass: '308 consumer: Range-header offset parsing narrows',
    file: 'packages/remote/src/upload-stream.ts',
    name: 'parseUploadResumeOffset',
    from: '/^bytes=0-(\\d+)$/',
    to: '/^bytes 0-(\\d+)$/',
  },
  {
    breakClass: '308 consumer: the resumed request emits a different Content-Range',
    file: 'packages/remote/src/upload-stream.ts',
    name: 'buildUploadRequestHeaders',
    from: "'content-range': `bytes ${startOffset}-${payloadSize - 1}/${payloadSize}`,",
    to: "'content-range': `bytes=${startOffset}-${payloadSize - 1}/${payloadSize}`,",
  },
  {
    breakClass: '308 consumer: the client stops treating 308 as resume-and-continue',
    file: 'packages/remote/src/upload-stream.ts',
    name: 'isUploadResumeStatus',
    from: 'statusCode === 308',
    to: 'statusCode === 208',
  },
  {
    breakClass: '308 consumer: the streamed response shape a caller parses narrows',
    file: 'packages/remote/src/upload-stream.ts',
    name: 'UploadStreamResponse',
    from: 'statusMessage?: string;',
    to: '',
  },
  {
    breakClass: '308 consumer: header value coercion drops a released form',
    file: 'packages/remote/src/upload-stream.ts',
    name: 'parseNonNegativeIntegerHeader',
    from: 'firstHeaderValue(value)',
    to: 'undefined',
  },
];

for (const mutation of MUTATIONS) {
  test(`gate catches — ${mutation.breakClass}`, () => {
    const key = `${mutation.file}#${mutation.name}`;
    const source = readSource(mutation.file);

    assert.equal(
      digestDeclaration(mutation.file, source, mutation.name),
      ledger.declarations[key],
      `${key} is not pinned at its ledger digest, so this case would prove nothing about the gate.`,
    );

    // Scoped to the declaration's own span: a whole-file replace would silently
    // mutate a sibling that happens to share the substring, and throws rather
    // than no-oping when the text has moved on.
    const mutated = replaceInDeclaration(
      mutation.file,
      source,
      mutation.name,
      mutation.from,
      mutation.to,
    );
    assert.notEqual(mutated, source, `The mutation for ${key} did not change the source.`);

    assert.notEqual(
      digestDeclaration(mutation.file, mutated, mutation.name),
      ledger.declarations[key],
      `${key} absorbed a ${mutation.breakClass} without moving its digest, so the gate would let ` +
        `that break ship. The declaration listed in surface.ts is not the one carrying this ` +
        `contract — list the one that is.`,
    );
  });
}

// The closure's own red proof. Dropping a listed declaration from the claimed
// set stands in for never having listed it: if the walk still reports nothing,
// import/re-export resolution is not actually reaching that type and the
// closure claim is hollow — which is precisely the defect review P1 found.
const CLOSURE_PROBES: readonly { reachedFrom: string; omit: string }[] = [
  {
    // Crosses a package boundary AND a façade re-export
    // (`@agent-device/contracts/progress` → `../request-progress.ts`).
    reachedFrom: 'DaemonProgressEnvelope',
    omit: 'packages/contracts/src/request-progress.ts#RequestProgressEvent',
  },
  {
    // Declaration moved into packages/contracts; the consumer reaches it through the
    // package's exports map.
    reachedFrom: 'buildLeaseRpcParams',
    omit: 'packages/contracts/src/lease-scope.ts#LeaseRpcCommand',
  },
  {
    // Workspace specifier resolved through the package's own exports map.
    reachedFrom: 'DaemonResponse',
    omit: 'packages/kernel/src/errors.ts#DaemonError',
  },
  {
    // The consumer half of the auxiliary upload boundary, added after review:
    // proves those files are genuinely wired into the walk, not just listed.
    reachedFrom: 'requestUploadPreflight',
    omit: 'packages/remote/src/upload-client-artifact.ts#PreparedUploadArtifact',
  },
];

for (const probe of CLOSURE_PROBES) {
  test(`closure catches an unlisted wire type reached from ${probe.reachedFrom}`, () => {
    const claimed = new Set(WIRE_DECLARATIONS.map(wireDeclarationKey));
    assert.ok(
      claimed.delete(probe.omit),
      `${probe.omit} must be listed for this probe to mean anything.`,
    );

    const { omitted, unresolved } = findClosureGaps({
      repoRoot,
      readSource,
      declarations: WIRE_DECLARATIONS,
      claimed,
      waivers: WIRE_CLOSURE_WAIVERS,
      isExternalSpecifier: isExternalWireSpecifier,
    });

    assert.deepEqual(unresolved, [], 'The closure must place every name even while probing.');
    assert.ok(
      omitted.some((entry) => entry.startsWith(`${probe.omit} (`)),
      `Removing ${probe.omit} from the claimed set did not make the closure report it. The walk is ` +
        `not reaching that declaration, so listing it proves nothing.\nReported: ${
          omitted.join(', ') || '(nothing)'
        }`,
    );
  });
}
