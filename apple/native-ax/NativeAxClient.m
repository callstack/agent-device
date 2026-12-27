/*
 * The accessibility client behind the snapshot reader, without XCTAutomationSupport.
 *
 * XCTAutomationSupport answers a snapshot with one AXRuntime call: the parameterized user-testing
 * snapshot attribute, sent as the automation client. UIKit builds the tree in the app. This file makes
 * the same call, so the app returns the same dictionaries.
 */

#import "NativeAxClient.h"

#import <dlfcn.h>

typedef const void *(*CreateAppElementFn)(pid_t pid);
typedef int (*CopyParameterizedValueFn)(const void *element, int attribute, CFTypeRef parameter, CFTypeRef *value);
typedef void (*SetRequestingClientFn)(int client);
typedef NSNumber *_Nullable (*AttributeForNameFn)(NSString *name);

static const char kAxRuntimePath[] = "/System/Library/PrivateFrameworks/AXRuntime.framework/AXRuntime";
static NSString *const kSnapshotAttributeName = @"kAXXCParameterizedAttributeUserTestingSnapshotParameterized";
static NSString *const kBridgeNamePrefix = @"XC_";
// The client type XCTAutomationSupport names itself with. UIKit answers user-testing attributes for it.
static const int kAutomationClient = 2;

static const int kAxErrorNoValue = -25212;
static const int kAxErrorCannotComplete = -25204;

// The recovery ladder in SnapshotBridgeCapture.m retries at a lower depth on this domain and code.
static NSErrorDomain const kSnapshotErrorDomain = @"com.apple.dt.xctest.automation-support.error";
typedef NS_ENUM(NSInteger, NativeAxSnapshotError) {
  NativeAxSnapshotErrorRejected = 5,
  NativeAxSnapshotErrorCannotComplete = 7,
  NativeAxSnapshotErrorEmpty = 8,
};

typedef struct {
  CreateAppElementFn createAppElement;
  CopyParameterizedValueFn copyParameterizedValue;
  SetRequestingClientFn setRequestingClient;
  AttributeForNameFn attributeForName;
  int snapshotAttribute;
} NativeAxRuntimeFunctions;

/// The AXRuntime entry points, or NULL when this runtime lacks one.
static const NativeAxRuntimeFunctions *_Nullable runtimeFunctions(void)
{
  static NativeAxRuntimeFunctions functions;
  static BOOL available;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    dlopen(kAxRuntimePath, RTLD_NOW);
    functions.createAppElement = (CreateAppElementFn)dlsym(RTLD_DEFAULT, "_AXUIElementCreateAppElementWithPid");
    functions.copyParameterizedValue =
        (CopyParameterizedValueFn)dlsym(RTLD_DEFAULT, "AXUIElementCopyParameterizedAttributeValue");
    functions.setRequestingClient = (SetRequestingClientFn)dlsym(RTLD_DEFAULT, "_AXSetRequestingClient");
    functions.attributeForName = (AttributeForNameFn)dlsym(RTLD_DEFAULT, "AXAttributeForXCAttribute");
    if (!functions.createAppElement || !functions.copyParameterizedValue || !functions.setRequestingClient ||
        !functions.attributeForName) return;
    functions.snapshotAttribute = functions.attributeForName(kSnapshotAttributeName).intValue;
    available = functions.snapshotAttribute != 0;
  });
  return available ? &functions : NULL;
}

@implementation XCAccessibilityElement {
  id _element;
}

+ (nullable instancetype)elementWithProcessIdentifier:(pid_t)pid
{
  const NativeAxRuntimeFunctions *functions = runtimeFunctions();
  id element = functions ? CFBridgingRelease(functions->createAppElement(pid)) : nil;
  if (!element) return nil;
  XCAccessibilityElement *result = [self new];
  result->_element = element;
  return result;
}

- (nullable void *)AXUIElement
{
  return (__bridge void *)_element;
}
@end

@implementation XCTAccessibilityFramework

- (nullable instancetype)initForRemoteAccess
{
  if (!runtimeFunctions()) return nil;
  // A fresh simulator can have no accessibility preference and no live AX server.
  // Setting the preference alone only reaches the server after a reboot.
  bool (*enabled)(void) = dlsym(RTLD_DEFAULT, "_AXSApplicationAccessibilityEnabled");
  void (*enable)(bool) = dlsym(RTLD_DEFAULT, "_AXSApplicationAccessibilitySetEnabled");
  if (enabled && enable && !enabled()) enable(true);
  return [super init];
}

- (nullable id)userTestingSnapshotForElement:(id)element
                                     options:(NSDictionary<NSString *, id> *)options
                                       error:(NSError **)error
{
  const NativeAxRuntimeFunctions *functions = runtimeFunctions();
  functions->setRequestingClient(kAutomationClient);
  CFTypeRef value = NULL;
  int code = functions->copyParameterizedValue((__bridge const void *)element, functions->snapshotAttribute,
                                               (__bridge CFTypeRef)options, &value);
  id snapshot = CFBridgingRelease(value);
  if (code == 0 && snapshot) return snapshot;
  if (error) {
    NativeAxSnapshotError reason = code == 0 || code == kAxErrorNoValue ? NativeAxSnapshotErrorEmpty
        : code == kAxErrorCannotComplete                               ? NativeAxSnapshotErrorCannotComplete
                                                                       : NativeAxSnapshotErrorRejected;
    *error = [NSError errorWithDomain:kSnapshotErrorDomain code:reason userInfo:@{
      @"accessibility-error" : @(code),
      NSLocalizedDescriptionKey : [NSString stringWithFormat:@"accessibility snapshot failed with AXError %d", code],
    }];
  }
  return nil;
}
@end

__attribute__((used, visibility("default")))
NSDictionary<NSString *, id> *XCTDefaultSnapshotParameters(void)
{
  return @{
    @"maxArrayCount" : @(INT_MAX),
    @"maxChildren" : @(INT_MAX),
    @"maxDepth" : @(INT_MAX),
    @"traverseFromParentsToChildren" : @YES,
  };
}

__attribute__((used, visibility("default")))
NSArray<NSNumber *> *XCAXAccessibilityAttributesForStringAttributes(NSArray<NSString *> *names)
{
  const NativeAxRuntimeFunctions *functions = runtimeFunctions();
  NSMutableArray<NSNumber *> *numbers = [NSMutableArray arrayWithCapacity:names.count];
  if (!functions) return numbers;
  for (NSString *name in names) {
    if (![name hasPrefix:kBridgeNamePrefix]) continue;
    NSNumber *number = functions->attributeForName([name substringFromIndex:kBridgeNamePrefix.length]);
    if ([number isKindOfClass:NSNumber.class]) [numbers addObject:number];
  }
  return numbers;
}
