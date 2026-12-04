#!/usr/bin/env python3
"""Check the aligned APK shape emitted by the helper compiler before signing it."""

import argparse
import hashlib
import io
from pathlib import Path
import struct
import zipfile


MAX_APK_BYTES = 1024 * 1024
MAX_CONTENT_BYTES = 16 * 1024 * 1024
LOCAL = struct.Struct("<IHHHHHIIIHH")
END = struct.Struct("<IHHHHIIH")
LOCAL_SIGNATURE = 0x04034B50
END_SIGNATURE = 0x06054B50
REQUIRED_ENTRIES = {"AndroidManifest.xml", "classes.dex", "resources.arsc"}


def check_extra(data, *, allow_alignment_padding=False):
    offset = 0
    while offset < len(data):
        if len(data) - offset < 4:
            if allow_alignment_padding and not any(data[offset:]):
                return
            raise ValueError("truncated ZIP extra field")
        kind, length = struct.unpack_from("<HH", data, offset)
        if kind == 1:
            raise ValueError("ZIP64 extra field")
        offset += 4 + length
        if offset > len(data):
            raise ValueError("truncated ZIP extra field")


def check_local_entry(data, entry, offset, central_offset):
    if entry.header_offset != offset or offset + LOCAL.size > central_offset:
        raise ValueError("local ZIP entries must be contiguous")
    fields = LOCAL.unpack_from(data, offset)
    signature, _, flags, method, _, _, crc, packed, unpacked, name_len, extra_len = fields
    name_offset = offset + LOCAL.size
    extra_offset = name_offset + name_len
    payload_offset = extra_offset + extra_len
    end = payload_offset + packed
    if (
        signature != LOCAL_SIGNATURE
        or flags != entry.flag_bits
        or flags & ~0x800
        or method != entry.compress_type
        or method not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
        or (crc, packed, unpacked) != (entry.CRC, entry.compress_size, entry.file_size)
        or end > central_offset
        or data[name_offset:extra_offset] != entry.filename.encode("utf-8")
    ):
        raise ValueError("ZIP local and central entry metadata disagree")
    check_extra(data[extra_offset:payload_offset], allow_alignment_padding=True)
    check_extra(entry.extra)
    return end


def check_apk(path):
    if path.is_symlink() or not path.is_file() or path.stat().st_size > MAX_APK_BYTES:
        raise ValueError("expected a bounded regular APK")
    data = path.read_bytes()
    if not END.size <= len(data) <= MAX_APK_BYTES:
        raise ValueError("APK length outside accepted range")
    end_offset = len(data) - END.size
    signature, disk, directory_disk, disk_count, count, size, offset, comment = END.unpack_from(
        data, end_offset
    )
    if (
        signature != END_SIGNATURE
        or disk != 0
        or directory_disk != 0
        or disk_count != count
        or not 1 <= count <= 64
        or offset + size != end_offset
        or comment != 0
    ):
        raise ValueError("expected one classic ZIP directory ending at EOF")

    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        entries = archive.infolist()
        names = {entry.filename for entry in entries}
        if (
            archive.start_dir != offset
            or len(entries) != count
            or len(names) != count
            or not REQUIRED_ENTRIES <= names
            or any(
                name not in REQUIRED_ENTRIES
                and (not name.startswith("res/") or any(p in {"", ".", ".."} for p in name.split("/")))
                for name in names
            )
            or any("\\" in name for name in names)
            or sum(entry.file_size for entry in entries) > MAX_CONTENT_BYTES
        ):
            raise ValueError("unexpected, duplicate or oversized APK entries")
        next_offset = 0
        for entry in sorted(entries, key=lambda entry: entry.header_offset):
            next_offset = check_local_entry(data, entry, next_offset, offset)
        if next_offset != offset:
            raise ValueError("unexpected bytes before the ZIP directory")
        if archive.testzip() is not None:
            raise ValueError("APK entry checksum mismatch")
    return hashlib.sha256(data).hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("apk", type=Path)
    args = parser.parse_args()
    try:
        print(check_apk(args.apk))
    except (OSError, ValueError, zipfile.BadZipFile) as error:
        parser.exit(1, f"Unsigned Android helper rejected: {error}\n")


if __name__ == "__main__":
    main()
