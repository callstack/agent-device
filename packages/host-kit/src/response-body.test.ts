import { expect, test, vi } from 'vitest';
import { readBoundedResponse, readBoundedResponseText, refuseRedirect } from './response-body.ts';

function streamed(chunks: Uint8Array[], cancel = vi.fn(), close = true): Response {
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        if (close) controller.close();
      },
      cancel,
    }),
    { status: 502 },
  );
}

test('a response without a body reads as empty bytes', async () => {
  expect(await readBoundedResponse(new Response(null, { status: 204 }), 8)).toEqual(
    new Uint8Array(),
  );
});

test('a body at the limit is accepted and one byte more fails typed with the status', async () => {
  expect((await readBoundedResponse(streamed([new Uint8Array(8)]), 8)).byteLength).toBe(8);
  const cancel = vi.fn();
  await expect(
    readBoundedResponse(streamed([new Uint8Array(9)], cancel, false), 8),
  ).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: { reason: 'provider_response_too_large', limitBytes: 8, status: 502 },
  });
  expect(cancel).toHaveBeenCalledTimes(1);
});

test('text decoding joins a character split across chunks', async () => {
  const bytes = new TextEncoder().encode('é');
  const text = await readBoundedResponseText(streamed([bytes.slice(0, 1), bytes.slice(1)]), 8);
  expect(text).toBe('é');
});

test.each([300, 301, 307, 399])('refuseRedirect refuses status %i', async (status) => {
  await expect(refuseRedirect(new Response(null, { status }))).rejects.toMatchObject({
    details: { reason: 'provider_redirect_refused', status },
  });
});

test.each([204, 400])('refuseRedirect passes status %i', async (status) => {
  await expect(refuseRedirect(new Response(null, { status }))).resolves.toBeUndefined();
});
