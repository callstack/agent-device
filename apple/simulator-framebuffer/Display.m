#import "Pixels.h"
#import <IOSurface/IOSurface.h>
#import <dlfcn.h>
#import <poll.h>
#import <unistd.h>

@protocol ScreenBacklight
- (int)state;
@end

@interface NSObject (SimulatorDisplay)
+ (id)sharedServiceContextForDeveloperDir:(NSString *)dir error:(NSError **)error;
- (id)deviceSetWithPath:(NSString *)path error:(NSError **)error;
- (id)defaultDeviceSetWithError:(NSError **)error;
- (NSArray *)availableDevices;
- (NSUUID *)UDID;
- (NSUInteger)state;
- (NSUUID *)deviceUDID;
- (unsigned long long)bootGeneration;
- (id)io;
- (NSArray *)ioPorts;
- (NSArray *)deviceIOPorts;
- (id)descriptor;
- (id)screenProperties;
- (IOSurfaceRef)framebufferSurface;
- (NSUInteger)screenType;
- (int)powerState;
- (id<ScreenBacklight>)backlight;
- (unsigned int)uiOrientation;
- (id)currentMode;
- (double)preferredUIScale;
- (CGSize)pixelSize;
- (id)uniqueId;
@end

// The two verified Simulator layouts carry the same RGB bytes as the corresponding simctl PNG.
static BOOL supportedLayout(IOSurfaceRef surface) {
  if (IOSurfaceGetPixelFormat(surface) != 'BGRA' || IOSurfaceGetBytesPerElement(surface) != 4 ||
      IOSurfaceGetPlaneCount(surface)) return NO;
  NSDictionary *values = CFBridgingRelease(IOSurfaceCopyAllValues(surface));
  id space = values[@"IOSurfaceColorSpace"], primaries = values[@"IOSurfaceColorPrimaries"];
  return [values[@"IOSurfaceTransferFunction"] isEqual:@"IEC_sRGB"] &&
    (([space isEqual:@7] && [primaries isEqual:@"P3_D65"]) ||
     ([space isEqual:@15] && [primaries isEqual:@"ITU_R_709_2"]));
}

static NSData *copyVisibleRows(IOSurfaceRef surface, size_t width, size_t height, BOOL *changed) {
  const size_t stride = IOSurfaceGetBytesPerRow(surface);
  const size_t row = width * 4;
  if (stride < row || stride > IOSurfaceGetAllocSize(surface) / height) return nil;
  NSMutableData *copy = [NSMutableData dataWithLength:row * height];
  uint32_t start = 0, end = 0;
  if (!copy || IOSurfaceLock(surface, kIOSurfaceLockReadOnly, &start)) return nil;
  const uint8_t *base = IOSurfaceGetBaseAddress(surface);
  if (base) {
    uint8_t *out = copy.mutableBytes;
    for (size_t y = 0; y < height; y++) memcpy(out + y * row, base + y * stride, row);
  }
  if (IOSurfaceUnlock(surface, kIOSurfaceLockReadOnly, &end) || !base) return nil;
  if (start != end) {
    *changed = YES;
    return nil;
  }
  return copy;
}

@interface DisplayReader : NSObject {
  id _device, _io;
  NSArray *_ports, *_screens;
  unsigned long long _generation;
}
@end

@implementation DisplayReader
- (instancetype)initWithDeveloperDir:(NSString *)dir udid:(NSUUID *)udid setPath:(NSString *)path {
  if (!(self = [super init])) return nil;
  id service = [NSClassFromString(@"SimServiceContext") sharedServiceContextForDeveloperDir:dir error:NULL];
  if (path && ![service respondsToSelector:@selector(deviceSetWithPath:error:)]) return nil;
  id set = path ? [service deviceSetWithPath:path error:NULL] : [service defaultDeviceSetWithError:NULL];
  for (id device in [set availableDevices]) {
    if ([[device UDID] isEqual:udid]) _device = device;
  }
  _io = [_device io];
  // Opening the IO ports populates bootGeneration. Pin the inventory before resolving descriptors.
  if (![[_io ioPorts] count]) return nil;
  _generation = [_io bootGeneration];
  if (!_generation || ![[_io deviceUDID] isEqual:udid]) return nil;
  NSMutableArray *screens = [NSMutableArray array];
  _ports = [_io deviceIOPorts];
  for (id port in [_io ioPorts]) {
    id descriptor = [port descriptor];
    if ([descriptor respondsToSelector:@selector(screenProperties)]) [screens addObject:descriptor];
  }
  if (!_ports || !_ports.count || !screens.count) return nil;
  _screens = screens;
  return self;
}

// Screen descriptors belong to one boot and one port inventory. Their properties are always live.
- (BOOL)inventoryIsCurrent {
  return [(NSObject *)_device state] == 3 && [_device io] == _io &&
    [_io bootGeneration] == _generation && [_io deviceIOPorts] == _ports;
}

- (id)activeScreen:(id *)properties {
  if (![self inventoryIsCurrent]) return nil;
  id screen = nil;
  for (id descriptor in _screens) {
    id p = [descriptor screenProperties];
    if (!p) return nil;
    if ([p screenType] && ![p powerState]) continue;
    if (screen || [p screenType] || [p powerState] != 1 || [[p backlight] state] <= 0) return nil;
    screen = descriptor;
    *properties = p;
  }
  return screen;
}

- (NSData *)capture:(uint32_t)density header:(uint32_t *)header changed:(BOOL *)changed {
  id before;
  id screen = [self activeScreen:&before];
  // A dark panel or powered external display can change without replacing the ports.
  if (!screen) return [self inventoryIsCurrent] ? [NSData data] : nil;
  id identity = [before uniqueId];
  const unsigned orientation = [before uiOrientation];
  const double scale = [[before currentMode] preferredUIScale];
  if (!identity || orientation < 1 || orientation > 4 ||
      (scale != 2 && scale != 3)) return nil;
  // A non-integral resize belongs to the standard path. This request does not break the pipe.
  if (density != 1 && density != scale) return [NSData data];
  const unsigned turns[] = {0, 0, 2, 1, 3};
  const unsigned turn = turns[orientation], step = (unsigned)scale / density;
  IOSurfaceRef surface = [screen framebufferSurface];
  if (!surface) return [self inventoryIsCurrent] ? [NSData data] : nil;
  CFRetain(surface);
  __block NSData *encoded = nil;
  NSData *copy = nil;
  size_t width = IOSurfaceGetWidth(surface), height = IOSurfaceGetHeight(surface);
  @try {
    const CGSize size = [before pixelSize];
    if (!width || width >= height || height > 8192 || width * height > 16 * 1024 * 1024 ||
        size.width != width || size.height != height || width % step || height % step) return nil;
    if (!supportedLayout(surface)) {
      header[2] = htonl(UINT32_MAX - 1);
      return nil;
    }
    copy = copyVisibleRows(surface, width, height, changed);
    if (!copy) return nil;
    __block BOOL matched = NO;
    dispatch_apply(2, DISPATCH_APPLY_AUTO, ^(size_t work) {
      @autoreleasepool {
        if (work) {
          encoded = encodePNG((Pixels){copy.bytes, width, height, width * 4, turn, step});
          return;
        }
        id after;
        if ([self activeScreen:&after] != screen ||
            ![identity isEqual:[after uniqueId]] || orientation != [after uiOrientation] ||
            scale != [[after currentMode] preferredUIScale] || !CGSizeEqualToSize(size, [after pixelSize])) return;
        IOSurfaceRef current = [screen framebufferSurface];
        matched = current && IOSurfaceGetID(current) == IOSurfaceGetID(surface);
      }
    });
    if (!matched) {
      *changed = YES;
      return nil;
    }
  } @finally {
    CFRelease(surface);
  }
  header[3] = htonl((uint32_t)width);
  header[4] = htonl((uint32_t)height);
  header[5] = htonl((uint32_t)scale);
  header[6] = htonl(turn);
  header[7] = htonl(step);
  return encoded;
}
@end

static DisplayReader *readerForRequest(DisplayReader *reader, NSString *dir, NSUUID *udid, NSString *path) {
  CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0, false);
  if ([reader inventoryIsCurrent]) return reader;
  return [[DisplayReader alloc] initWithDeveloperDir:dir udid:udid setPath:path];
}

static BOOL readRequest(uint32_t *request) {
  struct pollfd input = {STDIN_FILENO, POLLIN, 0};
  size_t received = 0;
  while (received < 12 && poll(&input, 1, 60000) > 0) {
    ssize_t n = read(STDIN_FILENO, (uint8_t *)request + received, 12 - received);
    if (n <= 0) return NO;
    received += n;
  }
  return received == 12 && !memcmp(request, "ADP1", 4);
}

int main(int argc, char **argv) {
  @autoreleasepool {
    if ((argc != 3 && argc != 4) || !dlopen("/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator",
                             RTLD_NOW)) return 1;
    NSUUID *udid = [[NSUUID alloc] initWithUUIDString:@(argv[2])];
    if (!udid) return 2;
    NSString *path = argc == 4 ? @(argv[3]) : nil;
    if (argc == 4 && !path.length) return 2;
    DisplayReader *reader = nil;
    uint32_t request[3];
    while (readRequest(request)) {
      @autoreleasepool {
        reader = readerForRequest(reader, @(argv[1]), udid, path);
        uint32_t header[8] = {request[0], request[1]};
        NSTimeInterval deadline = NSProcessInfo.processInfo.systemUptime + 0.05;
        NSData *png;
        BOOL changed;
        do {
          @autoreleasepool {
            changed = NO;
            png = [reader capture:ntohl(request[2]) header:header changed:&changed];
          }
        } while (changed && NSProcessInfo.processInfo.systemUptime < deadline);
        // A simulator can boot, replace its display or wake between requests. Permit a fresh bind.
        BOOL stale = !png && (changed || ![reader inventoryIsCurrent]);
        if (stale) header[2] = htonl(UINT32_MAX);
        else if (png && png.length <= 32 * 1024 * 1024) header[2] = htonl((uint32_t)png.length);
        else if (!header[2]) return 4;
        if (fwrite(header, sizeof(header), 1, stdout) != 1 ||
            (png.length && fwrite(png.bytes, png.length, 1, stdout) != 1) || fflush(stdout)) return 5;
      }
    }
  }
  return 0;
}
