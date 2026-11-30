import { expect, test } from 'vitest';
import { readLimrunControlJson } from './limrun-http-response.ts';

test('stops an oversized Limrun control response before accepting its body', async () => {
  const response = new Response('{}', {
    headers: { 'content-length': String(32 * 1024 * 1024 + 1) },
  });

  await expect(readLimrunControlJson(response)).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: { reason: 'provider_response_too_large', limitBytes: 32 * 1024 * 1024 },
  });
});

test('stops a streaming Limrun control response without a declared length', async () => {
  const response = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(32 * 1024 * 1024 + 1));
      },
    }),
  );

  await expect(readLimrunControlJson(response)).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: { reason: 'provider_response_too_large', limitBytes: 32 * 1024 * 1024 },
  });
});

test('parses a bounded Limrun control response with a UTF-8 byte-order mark', async () => {
  const response = new Response('\ufeff{"synced":true}');
  await expect(readLimrunControlJson(response)).resolves.toEqual({ synced: true });
});
