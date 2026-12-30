import { test, expect } from 'vitest';
import { parseMicrophoneInput } from '../microphone-input.ts';
test('preserves a phrase and rejects empty or excessive speech', () => {
  expect(parseMicrophoneInput('speak', ['hello world'])).toEqual({ text: 'hello world' });
  for (const args of [[], ['  '], ['a', 'b'], ['a'.repeat(501)], ['\0']])
    expect(() => parseMicrophoneInput('speak', args)).toThrow();
});
test('requires bounded canonical base64 WAV data, never a daemon path', () => {
  const wav = Buffer.alloc(46);
  wav.write('RIFF');
  wav.write('WAVE', 8);
  const audioBase64 = wav.toString('base64');
  expect(parseMicrophoneInput('inject-audio', [audioBase64])).toEqual({ audioBase64 });
  for (const bad of [
    '/tmp/test.wav',
    audioBase64 + '!',
    'A'.repeat(700000),
    Buffer.alloc(45).toString('base64'),
  ])
    expect(() => parseMicrophoneInput('inject-audio', [bad])).toThrow();
});
