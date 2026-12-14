"""Generate a known signal or check the probe's per-buffer measurements."""
import math
import struct
import sys
import wave
from pathlib import Path


def require(condition, message):
    if not condition:
        raise SystemExit(message)


mode, path, *offset = sys.argv[1:]
if mode == "generate":
    with wave.open(path, "wb") as output:
        output.setparams((1, 2, 48000, 0, "NONE", "not compressed"))
        output.writeframes(b"".join(
            struct.pack("<h", round(16384 * math.sin(2 * math.pi * 660 * i / 48000)))
            for i in range(48000)
        ))
    sys.exit(0)

lines = Path(path).read_text().splitlines(keepends=True)
rows = [tuple(map(float, line.split())) for line in lines[int(offset[0]) if offset else 0:]
        if line.endswith("\n")]
require(len(rows) >= 6, "Missing microphone callbacks")
require(all(rms < 0.0001 for _, rms, _ in rows[-4:]), "Expected trailing silence")
if mode == "silence":
    require(all(rms < 0.0001 for _, rms, _ in rows), "Unexpected input before playback")
elif mode == "tone":
    duration = sum(dt for dt, rms, hz in rows if rms > 0.1 and abs(hz - 660) <= max(10, 1.1/dt))
    require(0.8 < duration < 1.2, f"Expected one second of 660 Hz, got {duration:.3f}s")
elif mode == "speech":
    require(sum(dt for dt, rms, _ in rows if rms > 0.001) > 0.2, "Speech was silent")
else:
    raise SystemExit("Unknown check")
print(f"{mode} passed")
