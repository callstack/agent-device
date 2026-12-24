package com.callstack.agentdevice.snapshothelper;

import android.graphics.Bitmap;
import android.os.Build;
import java.io.ByteArrayOutputStream;
import java.io.DataOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.zip.CRC32;
import java.util.zip.CheckedOutputStream;
import java.util.zip.Deflater;
import java.util.zip.DeflaterOutputStream;

final class ScreenshotPng {
  interface RowReader {
    void read(int[] pixels, int y);
  }

  private ScreenshotPng() {}

  static byte[] encode(Bitmap image) {
    if (Build.VERSION.SDK_INT >= 26 && !image.hasAlpha()
        && image.getColorSpace() != null && image.getColorSpace().isSrgb()
        && (image.getConfig() == Bitmap.Config.ARGB_8888
            || image.getConfig() == Bitmap.Config.HARDWARE)) {
      Bitmap pixels = image.getConfig() == Bitmap.Config.HARDWARE
          ? image.copy(Bitmap.Config.ARGB_8888, false) : image;
      if (pixels != null) {
        try {
          int width = pixels.getWidth();
          return encodeRgb(width, pixels.getHeight(),
              (row, y) -> pixels.getPixels(row, 0, width, 0, y, width, 1));
        } catch (IOException error) {
          throw new IllegalStateException("PNG encoding failed", error);
        } finally {
          if (pixels != image) pixels.recycle();
        }
      }
    }
    ByteArrayOutputStream bytes = new ByteArrayOutputStream();
    if (!image.compress(Bitmap.CompressFormat.PNG, 100, bytes)) {
      throw new IllegalStateException("PNG encoding failed");
    }
    return bytes.toByteArray();
  }

  static byte[] encodeRgb(int width, int height, RowReader read) throws IOException {
    ByteArrayOutputStream data = new ByteArrayOutputStream();
    Deflater deflater = new Deflater(Deflater.BEST_SPEED);
    try (DeflaterOutputStream stream = new DeflaterOutputStream(data, deflater, 32768)) {
      int[] pixels = new int[width];
      byte[] row = new byte[1 + 3 * width];
      for (int y = 0; y < height; y++) {
        read.read(pixels, y);
        int offset = 1;
        for (int pixel : pixels) {
          row[offset++] = (byte) (pixel >> 16);
          row[offset++] = (byte) (pixel >> 8);
          row[offset++] = (byte) pixel;
        }
        stream.write(row);
      }
    } finally {
      deflater.end();
    }

    ByteArrayOutputStream png = new ByteArrayOutputStream(data.size() + 85);
    DataOutputStream out = new DataOutputStream(png);
    out.writeLong(0x89504e470d0a1a0aL);
    byte[] header = ByteBuffer.allocate(13).putInt(width).putInt(height)
        .put((byte) 8).put((byte) 2).array();
    chunk(out, "IHDR", header);
    chunk(out, "sRGB", new byte[] {0});
    chunk(out, "sBIT", new byte[] {8, 8, 8});
    byte[] name = "IDAT".getBytes(StandardCharsets.US_ASCII);
    CRC32 crc = new CRC32();
    crc.update(name);
    out.writeInt(data.size());
    out.write(name);
    data.writeTo(new CheckedOutputStream(out, crc));
    out.writeInt((int) crc.getValue());
    chunk(out, "IEND", new byte[0]);
    return png.toByteArray();
  }

  private static void chunk(DataOutputStream out, String type, byte[] data) throws IOException {
    byte[] name = type.getBytes(StandardCharsets.US_ASCII);
    CRC32 crc = new CRC32();
    crc.update(name);
    crc.update(data);
    out.writeInt(data.length);
    out.write(name);
    out.write(data);
    out.writeInt((int) crc.getValue());
  }
}
