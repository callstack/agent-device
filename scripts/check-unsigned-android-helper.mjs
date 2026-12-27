import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { crc32, inflateRawSync } from 'node:zlib';

const MAX_APK_BYTES = 1024 * 1024;
const MAX_CONTENT_BYTES = 16 * 1024 * 1024;
const LOCAL_SIZE = 30;
const CENTRAL_SIZE = 46;
const END_SIZE = 22;
const UTF8_FLAG = 0x800;
const REQUIRED_ENTRIES = ['AndroidManifest.xml', 'classes.dex', 'resources.arsc'];
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function checkExtra(extra, allowAlignmentPadding = false) {
  let offset = 0;
  while (offset < extra.length) {
    if (extra.length - offset < 4) {
      // zipalign can append one to three zero bytes to a local extra field.
      if (allowAlignmentPadding && extra.subarray(offset).every((byte) => byte === 0)) return;
      throw new Error('truncated ZIP extra field');
    }
    if (extra.readUInt16LE(offset) === 1) throw new Error('ZIP64 extra field');
    offset += 4 + extra.readUInt16LE(offset + 2);
    if (offset > extra.length) throw new Error('truncated ZIP extra field');
  }
}

function readDirectoryBounds(data) {
  const end = data.length - END_SIZE;
  const count = data.readUInt16LE(end + 10);
  const start = data.readUInt32LE(end + 16);
  if (
    data.readUInt32LE(end) !== 0x06054b50 ||
    data.readUInt32LE(end + 4) !== 0 ||
    data.readUInt16LE(end + 8) !== count ||
    count < 1 ||
    count > 64 ||
    start + data.readUInt32LE(end + 12) !== end ||
    data.readUInt16LE(end + 20) !== 0
  ) {
    throw new Error('expected one classic ZIP directory ending at EOF');
  }
  return { start, end, count };
}

function isHelperEntryName(name) {
  if (name.includes('\\') || name.includes('\0')) return false;
  return (
    REQUIRED_ENTRIES.includes(name) ||
    (name.startsWith('res/') && !name.split('/').some((part) => ['', '.', '..'].includes(part)))
  );
}

function readCentralEntry(data, offset, end) {
  if (offset + CENTRAL_SIZE > end || data.readUInt32LE(offset) !== 0x02014b50) {
    throw new Error('invalid ZIP directory entry');
  }
  const nameStart = offset + CENTRAL_SIZE;
  const extraStart = nameStart + data.readUInt16LE(offset + 28);
  const commentStart = extraStart + data.readUInt16LE(offset + 30);
  const next = commentStart + data.readUInt16LE(offset + 32);
  if (next > end || data.readUInt16LE(offset + 34) !== 0) {
    throw new Error('invalid ZIP directory entry');
  }

  const flags = data.readUInt16LE(offset + 8);
  const method = data.readUInt16LE(offset + 10);
  const nameBytes = data.subarray(nameStart, extraStart);
  const name = utf8.decode(nameBytes);
  if (
    flags & ~UTF8_FLAG ||
    (!(flags & UTF8_FLAG) && nameBytes.some((byte) => byte > 0x7f)) ||
    (method !== 0 && method !== 8) ||
    !isHelperEntryName(name)
  ) {
    throw new Error('unexpected APK entry');
  }
  checkExtra(data.subarray(extraStart, commentStart));
  return {
    name,
    next,
    nameBytes,
    flags,
    method,
    checksum: data.readUInt32LE(offset + 16),
    packed: data.readUInt32LE(offset + 20),
    unpacked: data.readUInt32LE(offset + 24),
    localOffset: data.readUInt32LE(offset + 42),
  };
}

function readDirectory(data) {
  const { start, end, count } = readDirectoryBounds(data);
  const entries = [];
  const names = new Set();
  let totalSize = 0;
  let offset = start;
  for (let index = 0; index < count; index++) {
    const entry = readCentralEntry(data, offset, end);
    totalSize += entry.unpacked;
    if (names.has(entry.name) || totalSize > MAX_CONTENT_BYTES) {
      throw new Error('duplicate or oversized APK entries');
    }
    names.add(entry.name);
    entries.push(entry);
    offset = entry.next;
  }
  if (offset !== end || REQUIRED_ENTRIES.some((name) => !names.has(name))) {
    throw new Error('invalid APK directory contents');
  }
  return { entries, start };
}

function inflateEntry(payload, unpacked) {
  const { buffer, engine } = inflateRawSync(payload, {
    info: true,
    maxOutputLength: unpacked || 1,
  });
  if (engine.bytesWritten !== payload.length) {
    throw new Error('unexpected bytes after APK deflate stream');
  }
  return buffer;
}

function checkLocalEntry(data, entry, offset, directoryStart) {
  if (entry.localOffset !== offset || offset + LOCAL_SIZE > directoryStart) {
    throw new Error('local ZIP entries must be contiguous');
  }
  const nameStart = offset + LOCAL_SIZE;
  const extraStart = nameStart + data.readUInt16LE(offset + 26);
  const payloadStart = extraStart + data.readUInt16LE(offset + 28);
  const end = payloadStart + entry.packed;
  if (
    end > directoryStart ||
    data.readUInt32LE(offset) !== 0x04034b50 ||
    data.readUInt16LE(offset + 6) !== entry.flags ||
    data.readUInt16LE(offset + 8) !== entry.method ||
    data.readUInt32LE(offset + 14) !== entry.checksum ||
    data.readUInt32LE(offset + 18) !== entry.packed ||
    data.readUInt32LE(offset + 22) !== entry.unpacked ||
    !data.subarray(nameStart, extraStart).equals(entry.nameBytes)
  ) {
    throw new Error('ZIP local and central entry metadata disagree');
  }
  checkExtra(data.subarray(extraStart, payloadStart), true);
  const payload = data.subarray(payloadStart, end);
  const content = entry.method === 0 ? payload : inflateEntry(payload, entry.unpacked);
  if (content.length !== entry.unpacked || crc32(content) !== entry.checksum) {
    throw new Error('APK entry checksum or length mismatch');
  }
  return end;
}

function checkApk(path) {
  const file = lstatSync(path);
  if (!file.isFile() || file.size > MAX_APK_BYTES)
    throw new Error('expected a bounded regular APK');
  const data = readFileSync(path);
  if (data.length < END_SIZE || data.length > MAX_APK_BYTES) {
    throw new Error('APK length outside accepted range');
  }
  const directory = readDirectory(data);
  let offset = 0;
  for (const entry of directory.entries.sort((a, b) => a.localOffset - b.localOffset)) {
    offset = checkLocalEntry(data, entry, offset, directory.start);
  }
  if (offset !== directory.start) throw new Error('unexpected bytes before the ZIP directory');
  return createHash('sha256').update(data).digest('hex');
}

try {
  if (process.argv.length !== 3) throw new Error('Usage: check-unsigned-android-helper.mjs <apk>');
  console.log(checkApk(process.argv[2]));
} catch (error) {
  console.error(`Unsigned Android helper rejected: ${error.message}`);
  process.exitCode = 1;
}
