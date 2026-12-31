/*
 * Runs the native reader on the host against a fake AXRuntime. `fixtureDlsym` supplies the runtime's
 * functions, so the client, the bridge runtime, and the request rules are the real ones.
 */

#import "NativeAxClient.h"
#import "NativeAxRuntime.h"
#import "SnapshotBridgeRequest.h"
#import "SnapshotBridgeRuntime.h"

#import <CoreGraphics/CoreGraphics.h>
#import <objc/runtime.h>

static NSString *scenario;
static BOOL openedXCTestImage;
static int requestingClient;
static NSUInteger ownerReads;
static NSUInteger snapshotReads;
static id webHit;
static const int kSnapshotAttribute = 95006;

@interface AXElement : NSObject
@property(nonatomic) pid_t pid;
@property(nonatomic) CGRect frame;
@property(nonatomic, strong) id reference;
- (void *)elementRef;
@end

@implementation AXElement
+ (AXElement *)elementWithPid:(pid_t)pid
{
  AXElement *element = [self new];
  element.pid = pid;
  element.frame = CGRectMake(0, 0, 440, 956);
  element.reference = [NSObject new];
  return element;
}
+ (id)primaryApp
{
  ownerReads++;
  BOOL covered = [scenario isEqual:@"covered"] || ([scenario isEqual:@"covered-during-hit"] && ownerReads > 1);
  return [self elementWithPid:covered ? 99 : 7];
}
+ (id)systemApplication { return [self elementWithPid:1]; }
+ (id)elementAtCoordinate:(CGPoint)point withVisualPadding:(BOOL)padding
{
  if (padding || point.x != 80 || point.y != 147) return nil;
  if (webHit) return webHit;
  if ([scenario isEqual:@"no-element"]) return nil;
  return [self elementWithPid:[scenario isEqual:@"other-process"] ? 99 : 7];
}
- (void *)elementRef { return (__bridge void *)self.reference; }
@end

@interface FixtureDisplay : NSObject
@end
@implementation FixtureDisplay
- (void)update {}
- (unsigned long)pointScale { return 3; }
- (CGSize)nativeSize { return CGSizeMake(1320, 2868); }
- (NSString *)currentOrientation { return [scenario isEqual:@"no-orientation"] ? nil : @"rot0"; }
@end
// CoreGraphics loads the CADisplay of this Mac, whose orientation must not decide a test.
static BOOL replaceMainDisplay(void)
{
  Method method = class_getClassMethod(NSClassFromString(@"CADisplay"), sel_registerName("mainDisplay"));
  FixtureDisplay *display = [FixtureDisplay new];
  if (method) method_setImplementation(method, imp_implementationWithBlock(^id(id cls) { (void)cls; return display; }));
  return method != NULL;
}

static const void *createAppElement(pid_t pid) { return CFBridgingRetain([NSString stringWithFormat:@"app-%d", pid]); }
static void setRequestingClient(int client) { requestingClient = client; }
static NSNumber *attributeForName(NSString *name)
{
  NSDictionary *numbers = @{
    @"kAXXCAttributeElementType" : @5003, @"kAXXCAttributeElementBaseType" : @5004, @"kAXXCAttributeLabel" : @2001,
    @"kAXXCAttributeValue" : @2006, @"kAXXCAttributePlaceholderValue" : @5043, @"kAXXCAttributeIdentifier" : @5019,
    @"kAXXCAttributeFrame" : @2003, @"kAXXCAttributeAutomationType" : @5058, @"kAXXCAttributeTraits" : @2004,
    @"kAXXCAttributeIsUserInteractionEnabled" : @5034,
    @"kAXXCParameterizedAttributeUserTestingSnapshotParameterized" : @(kSnapshotAttribute),
  };
  if ([scenario isEqual:@"no-placeholder"] && [name isEqual:@"kAXXCAttributePlaceholderValue"]) return nil;
  return numbers[name];
}
static int copyParameterizedValue(const void *element, int attribute, CFTypeRef parameter, CFTypeRef *value)
{
  snapshotReads++;
  NSDictionary *options = (__bridge NSDictionary *)parameter;
  if (requestingClient != 2 || attribute != kSnapshotAttribute || !element) return -25201;
  if (![options[@"traverseFromParentsToChildren"] isEqual:@YES]) return -25201;
  if ([scenario isEqual:@"rejected-once"] && [options[@"maxDepth"] integerValue] > 32) return -25201;
  if ([scenario isEqual:@"timeout"]) return -25216;
  if ([scenario isEqual:@"cannot-complete"]) return -25204;
  if ([scenario isEqual:@"empty"]) return 0;
  *value = CFBridgingRetain(@{
    @"UIAccessibilitySnapshotKeyAttributes" : @{@5003 : @"UIButton", @2001 : @"Plain", @2004 : @1, @2003 : [NSValue valueWithRect:NSMakeRect(60, 127, 40, 40)]},
    @"UIAccessibilitySnapshotKeyChildren" : @[],
    @"UIAccessibilitySnapshotKeyChildrenCount" : @0,
  });
  return 0;
}
static uint32_t valueType(const void *value) { return [(__bridge id)value isKindOfClass:NSValue.class] ? 3 : 0; }
static Boolean valueGet(const void *value, uint32_t type, void *out)
{
  if (type != 3 || valueType(value) != 3) return false;
  *(CGRect *)out = [(__bridge NSValue *)value rectValue];
  return true;
}
static bool automationEnabled(void) { return true; }

void *fixtureDlopen(const char *path, int mode)
{
  (void)mode;
  if (strstr(path, "XCT")) openedXCTestImage = YES;
  return NULL;
}

void *fixtureDlsym(void *handle, const char *symbol)
{
  (void)handle;
  if (!strcmp(symbol, "_AXUIElementCreateAppElementWithPid")) return (void *)createAppElement;
  if (!strcmp(symbol, "AXUIElementCopyParameterizedAttributeValue")) return (void *)copyParameterizedValue;
  if (!strcmp(symbol, "_AXSetRequestingClient")) return (void *)setRequestingClient;
  if (!strcmp(symbol, "AXAttributeForXCAttribute")) return [scenario isEqual:@"no-runtime"] ? NULL : (void *)attributeForName;
  if (!strcmp(symbol, "AXValueGetType")) return (void *)valueType;
  if (!strcmp(symbol, "AXValueGetValue")) return (void *)valueGet;
  if (!strcmp(symbol, "_AXSAutomationEnabled")) return (void *)automationEnabled;
  return NULL;
}

static NSDictionary *verifyWebFrame(void)
{
  AXElement *hit = [AXElement elementWithPid:73];
  hit.frame = CGRectMake(60, 127, 40, 40);
  webHit = hit;
  NSString *children = @"UIAccessibilitySnapshotKeyChildren";
  NSString *attributes = @"UIAccessibilitySnapshotKeyAttributes";
  NSDictionary *button = @{
    attributes : @{@2001 : @"Click", @2003 : [NSValue valueWithRect:hit.frame]},
    @"UIAccessibilitySnapshotKeyElement" : hit.reference, children : @[],
  };
  NSDictionary *wrapper = @{attributes : @{@5003 : @"WebAccessibilityObjectWrapper"}, children : @[button]};
  NSArray *roots = [scenario isEqual:@"web-siblings"] ? @[@{children : @[]}, wrapper] : @[wrapper];
  NSDictionary *page = @{attributes : @{@5003 : @"WKAccessibilityWebPageObject"}, children : roots};
  BridgeRuntime *runtime = [[BridgeRuntime alloc] initWithError:NULL];
  BOOL verified = [runtime verifyScrolledPage:@{children : @[page]} host:CGRectMake(0, 100, 440, 700) pid:73];
  return @{@"verified" : @(verified)};
}

/// Prints the response of one request, plus what the reader did to get it.
int main(int argc, const char *argv[])
{
  @autoreleasepool {
    if (argc != 3 || !replaceMainDisplay()) return 2;
    scenario = @(argv[1]);
    NSData *body = [@(argv[2]) dataUsingEncoding:NSUTF8StringEncoding];
    NSDictionary *request = [NSJSONSerialization JSONObjectWithData:body options:0 error:NULL];
    NSDictionary *output = @{
      @"response" : [scenario hasPrefix:@"web-"] ? verifyWebFrame() : SnapshotBridgeHandleRequest(request),
      @"openedXCTestImage" : @(openedXCTestImage),
      @"snapshotReads" : @(snapshotReads),
    };
    NSData *encoded = [NSJSONSerialization dataWithJSONObject:output options:0 error:NULL];
    fwrite(encoded.bytes, 1, encoded.length, stdout);
    return 0;
  }
}
