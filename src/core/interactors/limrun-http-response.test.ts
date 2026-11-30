import { expect, test } from 'vitest';
import { readLimrunControlJson } from './limrun-http-response.ts';

test('stops an oversized Limrun control response before accepting its body', async () => {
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
