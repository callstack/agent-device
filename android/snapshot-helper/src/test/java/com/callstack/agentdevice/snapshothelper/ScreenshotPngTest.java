package com.callstack.agentdevice.snapshothelper;

import java.awt.image.BufferedImage;
import java.io.ByteArrayInputStream;
import java.io.DataInputStream;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.zip.CRC32;
import javax.imageio.ImageIO;

public final class ScreenshotPngTest {
  private ScreenshotPngTest() {}

  static void run() throws Exception {
    assertPixels(1, 1, new int[] {0xff0080ff});
    assertPixels(3, 2, new int[] {
        0xff000000, 0xffffffff, 0xff123456,
        0xffff0000, 0xff00ff00, 0xff0000ff
    });
    int[] varied = new int[127 * 73];
    for (int index = 0; index < varied.length; index += 1) {
      varied[index] = 0xff000000 | ((index * 0x7f31) & 0xffffff);
    }
    assertPixels(127, 73, varied);
  }

  private static void assertPixels(int width, int height, int[] pixels) throws Exception {
    byte[] encoded = ScreenshotPng.encodeRgb(width, height,
        (row, y) -> System.arraycopy(pixels, y * width, row, 0, width));
    assertChunks(encoded);
    BufferedImage decoded = ImageIO.read(new ByteArrayInputStream(encoded));
    if (decoded == null || decoded.getWidth() != width || decoded.getHeight() != height) {
      throw new AssertionError("PNG must decode at the source dimensions");
    }
    int[] actual = decoded.getRGB(0, 0, width, height, null, 0, width);
    if (!Arrays.equals(actual, pixels)) {
      throw new AssertionError("PNG pixels must match the source");
    }
  }

  private static void assertChunks(byte[] encoded) throws Exception {
    DataInputStream png = new DataInputStream(new ByteArrayInputStream(encoded));
    if (png.readLong() != 0x89504e470d0a1a0aL) {
      throw new AssertionError("PNG signature is invalid");
    }
    String[] expected = {"IHDR", "sRGB", "sBIT", "IDAT", "IEND"};
    for (String type : expected) {
      int length = png.readInt();
      byte[] name = new byte[4];
      png.readFully(name);
      byte[] data = new byte[length];
      png.readFully(data);
      CRC32 crc = new CRC32();
      crc.update(name);
      crc.update(data);
      if (!type.equals(new String(name, StandardCharsets.US_ASCII))
          || png.readInt() != (int) crc.getValue()) {
        throw new AssertionError("Invalid PNG chunk " + type);
      }
      if (type.equals("sRGB") && !Arrays.equals(data, new byte[] {0})) {
        throw new AssertionError("PNG must declare the sRGB color space");
      }
      if (type.equals("sBIT") && !Arrays.equals(data, new byte[] {8, 8, 8})) {
        throw new AssertionError("PNG must declare the source RGB precision");
      }
    }
    if (png.available() != 0) {
      throw new AssertionError("Unexpected data after PNG end");
    }
  }
}
