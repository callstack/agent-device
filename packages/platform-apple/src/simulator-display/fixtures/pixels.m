#import "Pixels.h"

int main(void) {
  @autoreleasepool {
    uint8_t rows[18][64];
    memset(rows, 0x7e, sizeof(rows));
    for (unsigned y = 0; y < 18; y++) {
      for (unsigned x = 0; x < 12; x++) {
        uint8_t *pixel = &rows[y][4 * x];
        pixel[0] = 15 * y;
        pixel[1] = 21 * x;
        pixel[2] = 255 - 12 * y - 3 * x;
        pixel[3] = 255;
      }
    }
    for (unsigned step = 1; step <= 3; step++) {
      for (unsigned turn = 0; turn < 4; turn++) {
        Pixels pixels = {rows[0], 12, 18, sizeof(rows[0]), turn, step};
        NSData *png = encodePNG(pixels);
        if (!png) return 1;
        puts([png base64EncodedStringWithOptions:0].UTF8String);
        rows[17][47] = 254;
        if (encodePNG(pixels)) return 2;
        rows[17][47] = 255;
      }
    }
  }
  return 0;
}
