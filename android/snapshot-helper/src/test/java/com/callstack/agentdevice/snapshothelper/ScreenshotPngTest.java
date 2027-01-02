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
    checkEncoderSelection();
    check(1, 1);
    check(257, 513);
    check(513, 257);
    // One noisy 16-row batch exceeds 64 KiB. A final row forces the next setInput.
    if (check(4096, 17) < 2) throw new AssertionError("Expected multiple IDAT chunks");
  }

  private static void checkEncoderSelection() {
    int[] pixels = new int[64 * 32];
    ScreenshotPng.Pixels source =
        (row, y, rows) -> System.arraycopy(pixels, y * 64, row, 0, rows * 64);
    for (int y = 0; y < 32; y++) Arrays.fill(pixels, y * 64, y * 64 + 32, 1);
    if (!ScreenshotPng.hasFlatRuns(64, 32, source)) throw new AssertionError("flat panels");
    for (int i = pixels.length / 2; i < pixels.length; i++) pixels[i] = i;
    if (ScreenshotPng.hasFlatRuns(64, 32, source)) throw new AssertionError("detailed lower half");
  }

  private static int check(int width, int height) throws Exception {
    int[] pixels = new Random(42).ints(width * height).map(rgb -> rgb | 0xff000000).toArray();
    byte[] png =
        ScreenshotPng.encode(
            width,
            height,
            (buffer, y, rows) -> System.arraycopy(pixels, y * width, buffer, 0, rows * width));
    int dataChunks = checkChecksums(png);
    BufferedImage image = ImageIO.read(new ByteArrayInputStream(png));
    if (image.getWidth() != width
        || image.getHeight() != height
        || !Arrays.equals(pixels, image.getRGB(0, 0, width, height, null, 0, width))) {
      throw new AssertionError("PNG changed the captured image");
    }
    return dataChunks;
  }

  private static int checkChecksums(byte[] png) {
    int dataChunks = 0;
    ByteBuffer chunks = ByteBuffer.wrap(png);
    chunks.position(8);
    while (chunks.hasRemaining()) {
      int length = chunks.getInt();
      if (chunks.getInt(chunks.position()) == 0x49444154) dataChunks++; // IDAT
      CRC32 crc = new CRC32();
      crc.update(png, chunks.position(), 4 + length);
      chunks.position(chunks.position() + 4 + length);
      if (chunks.getInt() != (int) crc.getValue()) throw new AssertionError("Invalid PNG checksum");
    }
    return dataChunks;
  }
}
