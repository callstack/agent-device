#import <Foundation/Foundation.h>
#import <arpa/inet.h>
#import <zlib.h>

typedef struct {
  const uint8_t *base;
  size_t width, height, stride;
  unsigned turn, step;
} Pixels;

// Average whole pixel blocks in upright order. Never export row padding or hidden RGB.
static BOOL writeRows(Pixels p, size_t width, size_t first, size_t end, uint8_t *out) {
  const unsigned n = p.step * p.step;
  uint8_t opaque = 255;
  for (size_t y = first; y < end; y++) {
    *out++ = 0; // PNG filter None
    for (size_t x = 0; x < width; x++) {
      size_t sx = x * p.step, sy = y * p.step;
      if (p.turn == 1) { sx = y * p.step; sy = p.height - (x + 1) * p.step; }
      if (p.turn == 2) { sx = p.width - (x + 1) * p.step; sy = p.height - (y + 1) * p.step; }
      if (p.turn == 3) { sx = p.width - (y + 1) * p.step; sy = x * p.step; }
      const uint8_t *src = p.base + sy * p.stride + 4 * sx;
      if (p.step == 1) {
        *out++ = src[2]; *out++ = src[1]; *out++ = src[0];
        opaque &= src[3];
        continue;
      }
      unsigned r = 0, g = 0, b = 0;
      for (unsigned j = 0; j < p.step; j++) {
        const uint8_t *q = src + j * p.stride;
        for (unsigned i = 0; i < p.step; i++, q += 4) {
          r += q[2]; g += q[1]; b += q[0]; opaque &= q[3];
        }
      }
      *out++ = (r + n / 2) / n; *out++ = (g + n / 2) / n; *out++ = (b + n / 2) / n;
    }
  }
  return opaque == 255;
}

static void appendChunk(NSMutableData *png, const char *type, const void *bytes, uint32_t length) {
  uint32_t n = htonl(length);
  [png appendBytes:&n length:4];
  [png appendBytes:type length:4];
  uLong crc = crc32(0, (const Bytef *)type, 4);
  if (length) {
    [png appendBytes:bytes length:length];
    crc = crc32(crc, bytes, length);
  }
  n = htonl(crc);
  [png appendBytes:&n length:4];
}

typedef struct {
  uint8_t *bytes;
  size_t size, raw;
  uLong checksum;
} Band;

static Band encodeBand(Pixels pixels, size_t width, size_t first, size_t end, BOOL last) {
  size_t length = (end - first) * (width * 3 + 1);
  NSMutableData *rows = [NSMutableData dataWithLength:length];
  if (!rows || !writeRows(pixels, width, first, end, rows.mutableBytes)) return (Band){0};
  size_t capacity = compressBound(length) + 32;
  uint8_t *out = malloc(capacity);
  if (!out) return (Band){0};
  z_stream s = {
    .next_in = rows.mutableBytes, .avail_in = (uInt)length,
    .next_out = out, .avail_out = (uInt)capacity,
  };
  if (deflateInit2(&s, 1, Z_DEFLATED, -15, 8, Z_DEFAULT_STRATEGY) == Z_OK) {
    int result = deflate(&s, last ? Z_FINISH : Z_SYNC_FLUSH);
    deflateEnd(&s);
    if (result == (last ? Z_STREAM_END : Z_OK) && !s.avail_in && s.avail_out)
      return (Band){out, s.total_out, length, adler32(1, rows.bytes, (uInt)length)};
  }
  free(out);
  return (Band){0};
}

// Each non-final band ends on a byte boundary without terminating the DEFLATE stream.
// A single zlib header and the combined Adler-32 wrap all bands in scanline order.
static NSData *encodePNG(Pixels pixels) {
  if (!pixels.base || !pixels.width || !pixels.height || pixels.turn > 3 ||
      pixels.step < 1 || pixels.step > 3 || pixels.width % pixels.step ||
      pixels.height % pixels.step || pixels.width > 8192 || pixels.height > 8192 ||
      pixels.width * pixels.height > 16 * 1024 * 1024 || pixels.stride < pixels.width * 4)
    return nil;
  const size_t width = (pixels.turn % 2 ? pixels.height : pixels.width) / pixels.step;
  const size_t height = (pixels.turn % 2 ? pixels.width : pixels.height) / pixels.step;
  const size_t count = MIN(height, 8);
  Band storage[8] = {0};
  Band *bands = storage;
  dispatch_apply(count, DISPATCH_APPLY_AUTO, ^(size_t i) {
    @autoreleasepool {
      bands[i] = encodeBand(pixels, width, height * i / count, height * (i + 1) / count, i + 1 == count);
    }
  });
  NSMutableData *stream = [NSMutableData dataWithBytes:"\x78\x01" length:2];
  uLong checksum = 1;
  for (size_t i = 0; i < count; i++) {
    Band b = bands[i];
    if (!b.bytes) { stream = nil; continue; }
    [stream appendBytes:b.bytes length:b.size];
    checksum = adler32_combine(checksum, b.checksum, b.raw);
    free(b.bytes);
  }
  if (!stream) return nil;
  uint32_t adler = htonl(checksum);
  [stream appendBytes:&adler length:4];
  NSMutableData *png = [NSMutableData dataWithBytes:"\x89PNG\r\n\x1a\n" length:8];
  uint32_t header[] = {htonl((uint32_t)width), htonl((uint32_t)height), htonl(0x08020000), 0};
  appendChunk(png, "IHDR", header, 13);
  appendChunk(png, "sRGB", "\0", 1);
  appendChunk(png, "IDAT", stream.bytes, (uint32_t)stream.length);
  appendChunk(png, "IEND", NULL, 0);
  return png;
}
