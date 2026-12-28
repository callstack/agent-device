import { expect, test } from 'vitest';
import { projectNetworkProviderEntry, redactNetworkLogText } from './network-redaction.ts';

const MAX_PAYLOAD_CHARS = 64;

const SECRET_NAMES = [
  'X-Access-Key X-Private-Key passwd pass db_pass pin userPin passcode otpCode userOtp',
  'userOTP credentials X-Amz-Signature user_code device_code code_verifier codeVerifier pwd',
  'otp login_otp passphrase session_id session-id sessionId Ocp-Apim-Subscription-Key',
  'x-functions-key X-Auth-Key X-Auth X-CSRF X-Session Authentication x_auth authKey',
].flatMap((names) => names.split(' '));

test.each(SECRET_NAMES)('%s names a secret in a header, a JSON body and text', (name) => {
  const projected = projectNetworkProviderEntry(
    {
      requestHeaders: { [name]: 'S3CRET' },
      requestBody: JSON.stringify({ [name]: 'S3CRET' }),
      responseBody: `a=1&${name}=S3CRET`,
    },
    { include: 'all', maxPayloadChars: MAX_PAYLOAD_CHARS },
  );
  expect(projected).toEqual({
    requestHeaders: { [name]: '[REDACTED]' },
    requestBody: JSON.stringify({ [name]: '[REDACTED]' }),
    responseBody: `a=1&${name}=[REDACTED]`,
  });
});

test.each(SECRET_NAMES)('%s names a secret in HTML, XML and multipart text', (name) => {
  const part = `form-data; name="${name}"\r\n`;
  const forms = [
    [`<input name="${name}" value=`, '"S3CRET">'],
    [`<${name}>`, `S3CRET</${name}>`],
    [`${part}\r\n`, 'S3CRET'],
    [`${part}Content-Type: `, 'text/plain\r\n\r\nS3CRET'],
  ] as const;
  for (const [shown, secret] of forms) {
    expect(redactNetworkLogText(`${shown}${secret}`)).toBe(`${shown}[REDACTED]`);
  }
});

test.each([
  'author: 3, x-author: 7, session_count: 8, x-session-count: 9, max-session: 5',
  '<Key>shown</Key>',
  '<input name="x-author" value="shown">',
])('a longer or shorter name than a secret one keeps its value: %s', (text) => {
  expect(redactNetworkLogText(text)).toBe(text);
});
