import { test, expect } from 'vitest';
import { parseMicrophoneInput } from '../microphone-input.ts';
test('preserves a phrase and rejects empty or excessive speech', () => {
  expect(parseMicrophoneInput('speak', ['hello world'])).toEqual({ text: 'hello world' });
  const phrase = '🎤'.repeat(500);
  expect(parseMicrophoneInput('speak', [phrase])).toEqual({ text: phrase });
  expect(() => parseMicrophoneInput('speak', [phrase + 'a'])).toThrow();
  for (const args of [[], ['  '], ['a', 'b'], ['a'.repeat(501)], ['\0']])
    expect(() => parseMicrophoneInput('speak', args)).toThrow();
});
test('requires bounded canonical base64 WAV data, never a daemon path', () => {
  // One mono 16-bit PCM sample at 48 kHz.
  const audioBase64 = 'UklGRiYAAABXQVZFZm10IBAAAAABAAEAgLsAAAB3AQACABAAZGF0YQIAAAAAAA==';
  expect(parseMicrophoneInput('inject-audio', [audioBase64])).toEqual({ audioBase64 });
  for (const bad of [
    '/tmp/test.wav',
    audioBase64 + '!',
    'A'.repeat(700000),
    Buffer.alloc(45).toString('base64'),
  ])
    expect(() => parseMicrophoneInput('inject-audio', [bad])).toThrow();
});
