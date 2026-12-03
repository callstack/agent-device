#import "RunnerAXTextValue.h"

#import <TargetConditionals.h>
#import <dlfcn.h>
#import <objc/message.h>
#import <objc/runtime.h>

#import "RunnerObjCExceptionCatcher.h"

@interface RunnerAXTextInputRead ()
- (instancetype)initWithIdentifier:(NSString *)identifier value:(nullable NSString *)value frame:(CGRect)frame;
@end

@implementation RunnerAXTextInputRead

- (instancetype)initWithIdentifier:(NSString *)identifier value:(nullable NSString *)value frame:(CGRect)frame {
  self = [super init];
  if (self) {
    _identifier = [identifier copy];
    _value = [value copy];
    _frame = frame;
  }
  return self;
}

@end

@interface RunnerAXFocusedTextInput ()
/// The element the value is set on. AXElement keeps each attribute it read, so reads go through
/// `remoteElement` instead.
@property(nonatomic, readonly) id element;
/// The element's AXUIElementRef: each read wraps it in a new AXElement, which reads live values.
@property(nonatomic, readonly) id remoteElement;
@end

#if TARGET_OS_IOS && TARGET_OS_SIMULATOR

static NSString *const RunnerAXTextValueRuntimePath =
  @"/System/Library/PrivateFrameworks/AXRuntime.framework/AXRuntime";

static Class _Nullable RunnerAXTextValueElementClass(void) {
  static Class cached = Nil;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    Class element = objc_lookUpClass("AXElement");
    if (element == Nil) {
      dlopen(RunnerAXTextValueRuntimePath.UTF8String, RTLD_NOW);
      element = objc_lookUpClass("AXElement");
    }
    cached = element;
  });
  return cached;
}

static BOOL RunnerAXTextValueResponds(id object, SEL selector) {
  return object != nil && [object respondsToSelector:selector];
}

static pid_t RunnerAXTextValuePid(id element) {
  if (!RunnerAXTextValueResponds(element, NSSelectorFromString(@"pid"))) return 0;
  return ((pid_t (*)(id, SEL))objc_msgSend)(element, NSSelectorFromString(@"pid"));
}

static NSString *_Nullable RunnerAXTextValueString(id element, SEL selector) {
  if (!RunnerAXTextValueResponds(element, selector)) return nil;
  id value = ((id (*)(id, SEL))objc_msgSend)(element, selector);
  return [value isKindOfClass:NSString.class] ? value : nil;
}

#endif

@implementation RunnerAXFocusedTextInput

- (instancetype)initWithElement:(id)element remoteElement:(id)remoteElement {
  self = [super init];
  if (self) {
    _element = element;
    _remoteElement = remoteElement;
  }
  return self;
}

+ (nullable RunnerAXFocusedTextInput *)lookUpForProcessIdentifier:(pid_t)processIdentifier {
#if TARGET_OS_IOS && TARGET_OS_SIMULATOR
  Class elementClass = RunnerAXTextValueElementClass();
  SEL primaryApp = NSSelectorFromString(@"primaryApp");
  SEL firstResponder = NSSelectorFromString(@"firstResponder");
  SEL hasTextEntry = NSSelectorFromString(@"hasTextEntry");
  if (processIdentifier <= 0 || elementClass == Nil || ![elementClass respondsToSelector:primaryApp]) {
    return nil;
  }
  __block id focused = nil;
  __block id remote = nil;
  NSString *exception = [RunnerObjCExceptionCatcher catchException:^{
    id application = ((id (*)(id, SEL))objc_msgSend)(elementClass, primaryApp);
    if (RunnerAXTextValuePid(application) != processIdentifier) return;
    if (!RunnerAXTextValueResponds(application, firstResponder)) return;
    id responder = ((id (*)(id, SEL))objc_msgSend)(application, firstResponder);
    if (RunnerAXTextValuePid(responder) != processIdentifier) return;
    if (!RunnerAXTextValueResponds(responder, hasTextEntry) ||
        !RunnerAXTextValueResponds(responder, NSSelectorFromString(@"setValue:")) ||
        !RunnerAXTextValueResponds(responder, NSSelectorFromString(@"frame"))) {
      return;
    }
    if (!((BOOL (*)(id, SEL))objc_msgSend)(responder, hasTextEntry)) return;
    SEL uiElement = NSSelectorFromString(@"uiElement");
    SEL axElement = NSSelectorFromString(@"axElement");
    if (!RunnerAXTextValueResponds(responder, uiElement) ||
        ![elementClass respondsToSelector:NSSelectorFromString(@"elementWithAXUIElement:")]) {
      return;
    }
    id ui = ((id (*)(id, SEL))objc_msgSend)(responder, uiElement);
    if (!RunnerAXTextValueResponds(ui, axElement)) return;
    remote = ((id (*)(id, SEL))objc_msgSend)(ui, axElement);
    if (remote == nil) return;
    focused = responder;
  }];
  if (exception != nil) {
    NSLog(@"AGENT_DEVICE_RUNNER_AX_TEXT_VALUE_LOOKUP_RAISED=%@", exception);
    return nil;
  }
  return focused == nil ? nil : [[self alloc] initWithElement:focused remoteElement:remote];
#else
  return nil;
#endif
}

- (nullable RunnerAXTextInputRead *)read {
#if TARGET_OS_IOS && TARGET_OS_SIMULATOR
  __block RunnerAXTextInputRead *read = nil;
  NSString *exception = [RunnerObjCExceptionCatcher catchException:^{
    id element = ((id (*)(id, SEL, id))objc_msgSend)(
      RunnerAXTextValueElementClass(), NSSelectorFromString(@"elementWithAXUIElement:"), self.remoteElement);
    if (!RunnerAXTextValueResponds(element, NSSelectorFromString(@"frame"))) return;
    CGRect frame = ((CGRect (*)(id, SEL))objc_msgSend)(element, NSSelectorFromString(@"frame"));
    read = [[RunnerAXTextInputRead alloc]
      initWithIdentifier:RunnerAXTextValueString(element, NSSelectorFromString(@"axIdentifier")) ?: @""
                   value:RunnerAXTextValueString(element, NSSelectorFromString(@"value"))
                   frame:frame];
  }];
  if (exception != nil) {
    NSLog(@"AGENT_DEVICE_RUNNER_AX_TEXT_VALUE_READ_RAISED=%@", exception);
    return nil;
  }
  return read;
#else
  return nil;
#endif
}

- (BOOL)replaceValue:(NSString *)value {
#if TARGET_OS_IOS && TARGET_OS_SIMULATOR
  NSString *exception = [RunnerObjCExceptionCatcher catchException:^{
    ((void (*)(id, SEL, id))objc_msgSend)(self.element, NSSelectorFromString(@"setValue:"), value);
  }];
  if (exception != nil) {
    NSLog(@"AGENT_DEVICE_RUNNER_AX_TEXT_VALUE_SET_RAISED=%@", exception);
    return NO;
  }
  return YES;
#else
  return NO;
#endif
}

@end
