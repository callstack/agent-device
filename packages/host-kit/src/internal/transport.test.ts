import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import type { IncomingMessage } from 'node:http';
import https from 'node:https';
import { PassThrough, Readable } from 'node:stream';
import { test } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import {
  consumeTextLines,
  createRpcPreauthSlots,
  loadNodeHttpRequester,
  readNodeHttpRequestBody,
  readNodeHttpResponseBody,
  timingSafeStringEqual,
} from '../transport.ts';

test('consumeTextLines trims complete lines and retains a partial line', () => {
  const first = consumeTextLines('', ' first\n\nsecond');
  assert.deepEqual(first.lines, ['first']);
  assert.equal(first.buffer, 'second');

  const second = consumeTextLines(first.buffer, '-part\n third \n');
  assert.deepEqual(second.lines, ['second-part', 'third']);
  assert.equal(second.buffer, '');
});

test('loadNodeHttpRequester selects the protocol module and keeps request mutable', async () => {
  const httpRequester = await loadNodeHttpRequester('http:');
  const httpsRequester = await loadNodeHttpRequester('https:');
  assert.equal(httpRequester, http);
  assert.equal(httpsRequester, https);

  const originalRequest = httpRequester.request;
  const stub = (() => {}) as unknown as typeof originalRequest;
  const mutableRequester = httpRequester as { request: typeof originalRequest };
  try {
    mutableRequester.request = stub;
    assert.equal(httpRequester.request, stub);
  } finally {
    mutableRequester.request = originalRequest;
  }
});

test('readNodeHttpResponseBody decodes the complete response stream', async () => {
  const response = Readable.from(['hello', Buffer.from(' world')]) as unknown as IncomingMessage;
  assert.equal(await readNodeHttpResponseBody(response), 'hello world');
  const observed: string[] = [];
  const progressing = Readable.from(['hello', Buffer.from(' world')]) as unknown as IncomingMessage;
  assert.equal(
    await readNodeHttpResponseBody(progressing, (chunk) => observed.push(chunk)),
    'hello world',
  );
  assert.deepEqual(observed, ['hello', ' world']);
});

test('readNodeHttpRequestBody returns bytes and preserves the caller error message at the limit', async () => {
  const request = bodyRequest([Buffer.from('hello '), Buffer.alloc(0), Buffer.from('world')]);
  const accepted: number[] = [];
  const onAcceptedBytes = (bytes: number) => accepted.push(bytes);
  assert.deepEqual(
    await readNodeHttpRequestBody(request, 11, 'body exceeded', onAcceptedBytes),
    Buffer.from('hello world'),
  );
  assert.deepEqual(accepted, [6, 5]);

  const oversized = bodyRequest([Buffer.from('hello '), Buffer.from('world!')]);
  accepted.length = 0;
  await assert.rejects(
    readNodeHttpRequestBody(oversized, 11, 'body exceeded', onAcceptedBytes),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'INVALID_ARGS');
      assert.equal(error.message, 'body exceeded');
      return true;
    },
  );
  assert.deepEqual(accepted, [6]);
  // The refusal leaves the request intact for its response owner to end.
  assert.equal((oversized as unknown as Readable).destroyed, false);
});

for (const rest of ['late', undefined]) {
  const moment = rest === undefined ? 'end' : 'next chunk';
  test(`readNodeHttpRequestBody refuses a body at its ${moment} once the signal aborts`, async () => {
    const request = Object.assign(new PassThrough(), { headers: {} });
    const expiry = new AbortController();
    const reason = new AppError('COMMAND_FAILED', 'expired');
    const accepted: number[] = [];
    const reading = readNodeHttpRequestBody(
      request as unknown as IncomingMessage,
      11,
      'body exceeded',
      (bytes) => {
        accepted.push(bytes);
        expiry.abort(reason);
        if (rest === undefined) request.end();
        else request.write(rest);
      },
      expiry.signal,
    );
    request.write('first');
    await assert.rejects(reading, reason);
    assert.deepEqual(accepted, [5], 'nothing was collected after the abort');
    if (rest !== undefined) assert.equal(request.destroyed, false);
  });
}

test('readNodeHttpRequestBody leaves a request alone when its signal aborted before the read', async () => {
  const request = Object.assign(new PassThrough(), { headers: { 'content-length': '12' } });
  request.resume();
  const reason = new AppError('COMMAND_FAILED', 'expired');
  await assert.rejects(
    readNodeHttpRequestBody(
      request as unknown as IncomingMessage,
      11,
      'body exceeded',
      undefined,
      AbortSignal.abort(reason),
    ),
    reason,
  );
  assert.equal(request.readableFlowing, true);
});

test('readNodeHttpRequestBody refuses a declared length over the bound before reading', async () => {
  const declared = bodyRequest([Buffer.from('ok')], { 'content-length': '12' });
  await assert.rejects(
    readNodeHttpRequestBody(declared, 11, 'body exceeded'),
    (error: unknown) => error instanceof AppError && error.message === 'body exceeded',
  );
  assert.equal(declared.readableEnded, false, 'no byte was read');
});

function bodyRequest(chunks: Buffer[], headers: Record<string, string> = {}): IncomingMessage {
  return Object.assign(Readable.from(chunks), { headers }) as unknown as IncomingMessage;
}

test('timingSafeStringEqual handles equal, unequal, and unequal-length secrets', () => {
  assert.equal(timingSafeStringEqual('secret', 'secret'), true);
  assert.equal(timingSafeStringEqual('secret', 'secreT'), false);
  assert.equal(timingSafeStringEqual('secret', 'secret-longer'), false);
  assert.equal(timingSafeStringEqual('', ''), true);
});

test('readNodeHttpResponseBody propagates response errors', async () => {
  const response = new EventEmitter() as unknown as IncomingMessage;
  response.setEncoding = (_encoding: BufferEncoding) => response;
  const promise = readNodeHttpResponseBody(response);
  const error = new Error('response failed');
  response.emit('error', error);
  await assert.rejects(promise, error);
});

test('a pre-auth slot retires exactly once, at end or at abort', () => {
  const acquire = createRpcPreauthSlots(1, 60_000);
  const gone = new AbortController();
  const first = acquire(gone.signal);
  assert.ok(first);
  assert.equal(acquire(new AbortController().signal), null);
  gone.abort();
  first.end();
  const second = acquire(new AbortController().signal);
  assert.ok(second, 'the caller leaving retired its slot');
  assert.equal(acquire(new AbortController().signal), null, 'end after abort freed no extra slot');
  second.end();
});
