package com.callstack.agentdevice.snapshothelper;

import java.io.ByteArrayOutputStream;
import java.util.zip.CRC32;
import java.util.zip.Deflater;

/** Encodes opaque sRGB screenshots in batches without a second full-size pixel buffer. */
final class ScreenshotPng {
  private static final int BUFFER_SIZE = 64 * 1024;
  private static final int RGB = 2;
  private static final int FILTER_NONE = 0;
  private static final int COMPRESSION_LEVEL = 4;

  interface Pixels {
    void read(int[] argb, int y, int rows);
  }

  private ScreenshotPng() {}

  // Unfiltered RGB expands photographs on slow links. Sample before choosing either encoder.
  static boolean hasFlatRuns(int width, int height, Pixels pixels) {
    int samples = Math.min(16, height);
    int[] row = new int[width];
    int budget = samples * width / 8;
    for (int i = 0; i < samples; i++) {
      pixels.read(row, (2 * i + 1) * height / (2 * samples), 1);
      for (int x = 1; x < width; x++) {
        if (row[x] != row[x - 1] && --budget < 0) return false;
      }
    }
    return true;
  }

  static byte[] encode(int width, int height, Pixels pixels) {
    ByteArrayOutputStream png = new ByteArrayOutputStream(BUFFER_SIZE);
    writeInt(png, 0x89504e47);
    writeInt(png, 0x0d0a1a0a);
    ByteArrayOutputStream header = new ByteArrayOutputStream(13);
    writeInt(header, width);
    writeInt(header, height);
    header.write(8);
    header.write(RGB);
    header.write(0);
    header.write(0);
    header.write(0);
    chunk(png, "IHDR", header.toByteArray(), 13);
    chunk(png, "sRGB", new byte[] {0}, 1);

    int batch = Math.min(16, height);
    int[] argb = new int[width * batch];
    byte[] scanlines = new byte[(width * 3 + 1) * batch];
    byte[] compressed = new byte[BUFFER_SIZE];
    Deflater zlib = new Deflater(COMPRESSION_LEVEL);
    try {
      for (int y = 0; y < height; y += batch) {
        int rows = Math.min(batch, height - y);
        pixels.read(argb, y, rows);
        int offset = 0;
        int index = 0;
        for (int row = 0; row < rows; row++) {
          scanlines[offset++] = FILTER_NONE;
          for (int x = 0; x < width; x++) {
            int color = argb[index++];
            scanlines[offset++] = (byte) (color >>> 16);
            scanlines[offset++] = (byte) (color >>> 8);
            scanlines[offset++] = (byte) color;
          }
        }
        zlib.setInput(scanlines, 0, offset);
        while (!zlib.needsInput()) drain(png, zlib, compressed);
      }
      zlib.finish();
      while (!zlib.finished()) drain(png, zlib, compressed);
    } finally {
      zlib.end();
    }
    chunk(png, "IEND", compressed, 0);
    return png.toByteArray();
  }

  private static void drain(ByteArrayOutputStream png, Deflater zlib, byte[] buffer) {
    int length = zlib.deflate(buffer);
    if (length > 0) chunk(png, "IDAT", buffer, length);
  }

  private static void chunk(ByteArrayOutputStream png, String name, byte[] data, int length) {
    writeInt(png, length);
    CRC32 crc = new CRC32();
    for (int i = 0; i < 4; i++) {
      png.write(name.charAt(i));
      crc.update(name.charAt(i));
    }
    png.write(data, 0, length);
    crc.update(data, 0, length);
    writeInt(png, (int) crc.getValue());
  }

  private static void writeInt(ByteArrayOutputStream out, int value) {
    out.write(value >>> 24);
    out.write(value >>> 16);
    out.write(value >>> 8);
    out.write(value);
  }
}
