import assert from 'node:assert/strict';
import { test } from 'vitest';
import { echoesCredential } from './credential-echo.ts';

const TOKEN = 'rdt_FAKE0000000000000000000000000000';
const bytes = (text: string) => new TextEncoder().encode(text);
const percent = (text: string) =>
  [...text].map((char) => `%${char.charCodeAt(0).toString(16)}`).join('');

test.each([
  ['raw bytes', `\u0089PNG${TOKEN}`],
  ['a URL-encoded copy', `https://storage.example/put?t=${encodeURIComponent(`${TOKEN}/`)}`],
  ['a JSON escape', `{"error":"\\u0072${TOKEN.slice(1)}"}`],
  ['a JSON key', `{"${TOKEN}":1}`],
  [
    'a percent-encoded URL field',
    JSON.stringify({ upload_url: `https://s.example/?t=${percent(TOKEN)}` }),
  ],
  [
    'a double-encoded URL field',
    JSON.stringify({ upload_url: `https://s.example/?t=${encodeURIComponent(percent(TOKEN))}` }),
  ],
])('finds the credential in %s', (_name, body) => {
  assert.equal(echoesCredential(bytes(body), TOKEN), true);
});

test.each([
  ['an unrelated JSON body', JSON.stringify({ success: true, error: 'rdt_other' })],
  ['malformed escapes', JSON.stringify({ url: 'https://s.example/?t=%E0%A4%A' })],
  ['a binary body', '\u0089PNG\r\n'],
])('finds no credential in %s', (_name, body) => {
  assert.equal(echoesCredential(bytes(body), TOKEN), false);
});
