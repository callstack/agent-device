#define main displayMain
#import "Display.m"
#undef main

@interface Light : NSObject <ScreenBacklight>
@end
@implementation Light
- (int)state { return 1; }
@end

@interface Panel : NSObject
@property int powerState;
@property NSUInteger screenType;
@end
@implementation Panel
- (id)screenProperties { return self; }
- (id)descriptor { return self; }
- (id)uniqueId { return self; }
- (unsigned int)uiOrientation { return 1; }
- (id)currentMode { return self; }
- (double)preferredUIScale { return 3; }
- (IOSurfaceRef)framebufferSurface { self.powerState = 0; return NULL; }
- (id<ScreenBacklight>)backlight { return [Light new]; }
@end

@interface SimServiceContext : NSObject
@property NSUUID *deviceUDID;
@property NSArray *deviceIOPorts;
@property NSArray *replacement;
@property unsigned long long bootGeneration;
@end

static SimServiceContext *context;
@implementation SimServiceContext
+ (id)sharedServiceContextForDeveloperDir:(NSString *)dir error:(NSError **)error { return context; }
- (id)defaultDeviceSetWithError:(NSError **)error { return self; }
- (id)deviceSetWithPath:(NSString *)path error:(NSError **)error {
  return [path isEqualToString:@"/set one"] ? self : nil;
}
- (NSArray *)availableDevices { return @[self]; }
- (NSUUID *)UDID { return self.deviceUDID; }
- (NSUInteger)state { return 3; }
- (id)io { return self; }
- (NSArray *)ioPorts {
  NSArray *ports = self.deviceIOPorts;
  if (self.replacement) {
    self.deviceIOPorts = self.replacement;
    self.replacement = nil;
  }
  return ports;
}
@end

static BOOL checkInventory(void) {
  context = [SimServiceContext new];
  context.deviceUDID = [NSUUID UUID];
  Panel *original = [Panel new], *integrated = [Panel new], *external = [Panel new];
  original.powerState = integrated.powerState = 1;
  external.screenType = 4;
  context.deviceIOPorts = @[original];
  DisplayReader *(^bind)(void) = ^{
    return [[DisplayReader alloc] initWithDeveloperDir:@"/xcode" udid:context.deviceUDID setPath:nil];
  };
  if (bind()) return NO;
  context.bootGeneration = 1;
  if (![[DisplayReader alloc] initWithDeveloperDir:@"/xcode" udid:context.deviceUDID setPath:@"/set one"]) return NO;
  if ([[DisplayReader alloc] initWithDeveloperDir:@"/xcode" udid:context.deviceUDID setPath:@"/missing"]) return NO;
  context.replacement = @[integrated, external];
  DisplayReader *reader = bind();
  id facts;
  integrated.powerState = 0;
  uint32_t header[8] = {};
  BOOL changed = NO;
  NSData *miss = [reader capture:1 header:header changed:&changed];
  if (!miss || miss.length || changed) return NO;
  integrated.powerState = 1;
  if ([reader activeScreen:&facts] != integrated) return NO;
  miss = [reader capture:1 header:header changed:&changed];
  if (!miss || miss.length || changed || integrated.powerState) return NO;
  integrated.powerState = 1;
  external.powerState = 1;
  if ([reader activeScreen:&facts]) return NO;
  external.powerState = 0;
  if ([reader activeScreen:&facts] != integrated) return NO;
  if (readerForRequest(reader, @"/xcode", context.deviceUDID, nil) != reader) return NO;
  context.bootGeneration++;
  if ([reader activeScreen:&facts]) return NO;
  if (readerForRequest(reader, @"/xcode", context.deviceUDID, @"/missing")) return NO;
  reader = readerForRequest(reader, @"/xcode", context.deviceUDID, @"/set one");
  if ([reader activeScreen:&facts] != integrated) return NO;
  context.deviceIOPorts = @[integrated, original];
  if ([reader activeScreen:&facts] || [bind() activeScreen:&facts]) return NO;
  original.powerState = 0;
  return ![bind() activeScreen:&facts];
}

int main(void) {
  @autoreleasepool {
    if (!checkInventory()) return 3;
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
