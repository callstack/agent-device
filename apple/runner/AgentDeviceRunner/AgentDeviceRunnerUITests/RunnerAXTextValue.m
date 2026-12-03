#import "RunnerAXTextValue.h"

#import <TargetConditionals.h>
#import <objc/message.h>
#import <objc/runtime.h>

#import "ForegroundApplicationGeometry.h"
#import "RunnerObjCExceptionCatcher.h"
#import "RunnerXCTestEventBridge.h"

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

static BOOL RunnerAXTextValueResponds(id object, SEL selector) {
  return object != nil && [object respondsToSelector:selector];
}

static pid_t RunnerAXTextValuePid(id<AgentDeviceForegroundElement> element) {
  if (!RunnerAXTextValueResponds(element, @selector(pid))) return 0;
  return [element pid];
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

+ (nullable RunnerAXFocusedTextInput *)lookUpForProcessIdentifier:(pid_t)processIdentifier
                                                           failure:(NSString *_Nullable *_Nonnull)failure {
  *failure = nil;
#if TARGET_OS_IOS && TARGET_OS_SIMULATOR
  Class<AgentDeviceForegroundElement> elementClass = (Class<AgentDeviceForegroundElement>)RunnerAXElementClass();
  SEL primaryApp = @selector(primaryApp);
  SEL firstResponder = NSSelectorFromString(@"firstResponder");
  SEL hasTextEntry = NSSelectorFromString(@"hasTextEntry");
  if (processIdentifier <= 0 || elementClass == Nil || ![elementClass respondsToSelector:primaryApp]) {
    *failure = @"AXRuntime has no AXElement primaryApp";
    return nil;
  }
  __block id focused = nil;
  __block id remote = nil;
  NSString *exception = [RunnerObjCExceptionCatcher catchException:^{
    id<AgentDeviceForegroundElement> application = [elementClass primaryApp];
    if (RunnerAXTextValuePid(application) != processIdentifier) return;
    if (!RunnerAXTextValueResponds(application, firstResponder)) return;
    id responder = ((id (*)(id, SEL))objc_msgSend)(application, firstResponder);
    if (RunnerAXTextValuePid((id<AgentDeviceForegroundElement>)responder) != processIdentifier) return;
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
    *failure = [NSString stringWithFormat:@"the AXRuntime first responder lookup raised %@", exception];
    return nil;
  }
  return focused == nil ? nil : [[self alloc] initWithElement:focused remoteElement:remote];
#else
  *failure = @"AXRuntime is available on an iOS simulator only";
  return nil;
#endif
}

- (nullable RunnerAXTextInputRead *)read {
#if TARGET_OS_IOS && TARGET_OS_SIMULATOR
  __block RunnerAXTextInputRead *read = nil;
  NSString *exception = [RunnerObjCExceptionCatcher catchException:^{
    id element = ((id (*)(id, SEL, id))objc_msgSend)(
      RunnerAXElementClass(), NSSelectorFromString(@"elementWithAXUIElement:"), self.remoteElement);
    if (!RunnerAXTextValueResponds(element, NSSelectorFromString(@"frame"))) return;
    CGRect frame = [(id<AgentDeviceForegroundElement>)element frame];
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
