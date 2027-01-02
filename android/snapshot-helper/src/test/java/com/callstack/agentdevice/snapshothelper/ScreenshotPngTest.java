package com.callstack.agentdevice.snapshothelper;

import java.awt.image.BufferedImage;
import java.io.ByteArrayInputStream;
import java.nio.ByteBuffer;
import java.util.Arrays;
import java.util.Random;
import java.util.zip.CRC32;
import javax.imageio.ImageIO;

public final class ScreenshotPngTest {
  private ScreenshotPngTest() {}

  public static void main(String[] args) throws Exception {
    run();
  }

  static void run() throws Exception {
    check(1, 1);
    check(257, 513);
    check(513, 257);
  }

  private static void check(int width, int height) throws Exception {
    int[] pixels = new Random(42).ints(width * height).map(rgb -> rgb | 0xff000000).toArray();
    byte[] png =
        ScreenshotPng.encode(
            width,
            height,
            (buffer, y, rows) -> System.arraycopy(pixels, y * width, buffer, 0, rows * width));
    checkChecksums(png);
    BufferedImage image = ImageIO.read(new ByteArrayInputStream(png));
    if (image.getWidth() != width
        || image.getHeight() != height
        || !Arrays.equals(pixels, image.getRGB(0, 0, width, height, null, 0, width))) {
      throw new AssertionError("PNG changed the captured image");
    }
  }

  private static void checkChecksums(byte[] png) {
    ByteBuffer chunks = ByteBuffer.wrap(png);
    chunks.position(8);
    while (chunks.hasRemaining()) {
      int length = chunks.getInt();
      CRC32 crc = new CRC32();
      crc.update(png, chunks.position(), 4 + length);
      chunks.position(chunks.position() + 4 + length);
      if (chunks.getInt() != (int) crc.getValue()) throw new AssertionError("Invalid PNG checksum");
    }
  }
}
