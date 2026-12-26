import fs from 'node:fs/promises';
import path from 'node:path';
import { beforeEach, expect, test } from 'vitest';
import { bindAndroidAdbHostStub } from './adb-host.fixtures.ts';
import { createAndroidFileHost } from './__tests__/test-utils/android-file-host.ts';
import { mkdtempForTest } from './__tests__/test-utils/tmp-dir.ts';
import {
  clearAndroidTestImeFlushRecord,
  readAndroidTestImeFlushRecord,
  writeAndroidTestImeFlushRecord,
} from './ime-recovery-marker.ts';

const SERIAL = 'emulator-5554';
const RECORD = { deadlineMs: 1234.5 } as const;

beforeEach(() => {
  bindAndroidAdbHostStub({ files: createAndroidFileHost() });
});

test('a written flush record reads back from the state dir and clears', async () => {
  const stateDir = await mkdtempForTest('ime-flush-record-');

  await writeAndroidTestImeFlushRecord(stateDir, SERIAL, RECORD);
  expect(await readAndroidTestImeFlushRecord(stateDir, SERIAL)).toEqual(RECORD);

  await clearAndroidTestImeFlushRecord(stateDir, SERIAL);
  expect(await readAndroidTestImeFlushRecord(stateDir, SERIAL)).toBeUndefined();
});

test('a written record carries the fields released version 1 readers require', async () => {
  const stateDir = await mkdtempForTest('ime-flush-record-');
  await writeAndroidTestImeFlushRecord(stateDir, SERIAL, RECORD);
  const file = path.join(stateDir, 'android-test-ime-flush', SERIAL);
  expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({
    version: 1,
    serial: SERIAL,
    ...RECORD,
    confirmed: false,
    writer: expect.any(String),
  });
});

test.each([
  ['a released daemon', { confirmed: true, writer: 'daemon-a' }],
  ['a deadline-only writer', {}],
])('reads the deadline from a version 1 record by %s', async (_writer, fields) => {
  const stateDir = await mkdtempForTest('ime-flush-record-');
  await writeAndroidTestImeFlushRecord(stateDir, SERIAL, RECORD);
  const file = path.join(stateDir, 'android-test-ime-flush', SERIAL);
  await fs.writeFile(file, JSON.stringify({ version: 1, serial: SERIAL, ...RECORD, ...fields }));
  expect(await readAndroidTestImeFlushRecord(stateDir, SERIAL)).toEqual(RECORD);
});

test('a record naming another serial or version is not read as this device', async () => {
  const stateDir = await mkdtempForTest('ime-flush-record-');
  await writeAndroidTestImeFlushRecord(stateDir, SERIAL, RECORD);
  const file = path.join(stateDir, 'android-test-ime-flush', SERIAL);
  const stored = JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, unknown>;

  await fs.writeFile(file, JSON.stringify({ ...stored, serial: 'emulator-5556' }));
  expect(await readAndroidTestImeFlushRecord(stateDir, SERIAL)).toBeUndefined();

  await fs.writeFile(file, JSON.stringify({ ...stored, version: 2 }));
  expect(await readAndroidTestImeFlushRecord(stateDir, SERIAL)).toBeUndefined();
});
