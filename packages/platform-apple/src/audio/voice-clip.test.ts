import { expect, test } from 'vitest';
import { singlePlayWav } from './voice-clip.ts';

function sample() {
  const b = Buffer.alloc(56);
  b.write('RIFF');
  b.writeUInt32LE(48, 4);
  b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(48000, 24);
  b.writeUInt32LE(96000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('JUNK', 36);
  b.writeUInt32LE(1, 40);
  b.write('data', 46);
  b.writeUInt32LE(2, 50);
  b.writeInt16LE(1234, 54);
  return b;
}
test('extracts mono PCM after odd RIFF chunks', () => {
  const { pcm, ms } = singlePlayWav(sample());
  expect(ms).toBe(1);
  expect(pcm.length).toBe(2);
  expect(pcm.readInt16LE(0)).toBe(1234);
  const wrongRate = sample();
  wrongRate.writeUInt32LE(44100, 24);
  expect(() => singlePlayWav(wrongRate)).toThrow();
  expect(() => singlePlayWav(sample().subarray(0, 55))).toThrow();
});
