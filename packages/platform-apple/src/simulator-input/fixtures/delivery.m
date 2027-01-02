#import <Foundation/Foundation.h>
#import "SimulatorHID.h"
static CFTypeRef recordedFrame(const RunnerHIDFunctions *functions, uint64_t sender, const CGPoint *points,
                               uint32_t count, uint32_t mask, Boolean touching) {
  (void)functions, (void)sender, (void)points, (void)count, (void)touching;
  return CFBridgingRetain(@(mask));
}
#define SimulatorCreateHandFrame recordedFrame
#define NSClassFromString(name) ([name isEqual:@"CADisplay"] ? NSClassFromString(@"TestPanel") : NSClassFromString(name))
#define main simulatorInputMain
#import "SimulatorInput.m"
#undef main
#undef NSClassFromString
#undef SimulatorCreateHandFrame
#include <assert.h>

static dispatch_semaphore_t reading, resumeRead;

@interface TestField : NSObject
@property int pid;
@property uint64_t traits;
@property(copy) NSString *axIdentifier;
@property(copy) NSString *value;
@property NSUInteger selections;
@end
@implementation TestField
- (NSRange)selectedTextRange { return NSMakeRange(0, 0); }
- (void)setSelectedTextRange:(NSRange)range {
  assert(range.length == self.value.length);
  self.selections++;
}
- (id)uiElement { return self; }
- (CFTypeRef)axElement { return NULL; }
@end

static TestField *responder;
@interface AXElement : NSObject
@end
@implementation AXElement
+ (id)firstResponder { return responder; }
+ (int)pid { return 42; }
+ (id)bundleId { return @"dev.app"; }
+ (id)uiElement { return self; }
+ (CFTypeRef)axElement { return (__bridge CFTypeRef)self; }
+ (id)elementWithAXUIElement:(CFTypeRef)ref { return (__bridge id)ref; }
+ (id)primaryApp {
  if (!reading) return self;
  dispatch_semaphore_signal(reading);
  dispatch_semaphore_wait(resumeRead, DISPATCH_TIME_FOREVER);
  return nil;
}
@end

@interface TestDisplay : NSObject
@property long displayType;
@property(copy) NSString *currentOrientation;
@property(copy) NSString *nextOrientation;
@end
@implementation TestDisplay
- (void)update { self.currentOrientation = self.nextOrientation; }
@end

@interface Occurrence : NSObject
@property int pid;
@property NSInteger kind;
@property uint64_t touchIdentifier;
@end
@implementation Occurrence
@end

static void staleReceipt(CFTypeRef client, RunnerHIDEventRef event) {
  (void)client;
  [observer touchDeliveryDidObserveOccurrence:(__bridge id)event];
  [observer touchUpOccuredForIdentifier:0 detached:NO context:0 pid:42];
}

static CFTypeRef property(CFTypeRef service, CFStringRef key) {
  NSDictionary *properties = (__bridge NSDictionary *)service;
  return CFBridgingRetain(properties[(__bridge NSString *)key]);
}

static CFArrayRef copyServices(CFTypeRef client) {
  return (CFArrayRef)CFRetain(client);
}

static uint64_t touchscreenSender(NSArray *services, NSString *uuid) {
  uint64_t sender = 0;
  return selectTouchscreen((__bridge CFTypeRef)services, uuid, &sender) ? 0 : sender;
}

static CFTypeRef registryID(CFTypeRef service) {
  return (__bridge CFTypeRef)((__bridge NSDictionary *)service)[@"registryID"];
}

#include "dispatch.h"

static void verifyFieldIdentity(void) {
  NSDictionary *identity = @{@"identifier": @"name", @"secure": @NO};
  TestField *field = [TestField new];
  field.pid = 42;
  field.axIdentifier = @"name";
  field.traits = 1ULL << 21;
  field.value = @"Text input field";
  responder = field;
  assert(focusedField(42, identity) == field);
  assert(!focusedField(43, identity));
  NSDictionary *clear = @{@"expectedPid": @42, @"fill": identity, @"text": @""};
  Outcome result = sendFieldText(clear, nowMs() + 100);
  assert([result.delivery isEqual:@"none"]);
  assert([result.failure.reason isEqual:@"clear-placeholder-ambiguous"]);
  // The caret stays at zero even after the selection request. No HID client
  // is installed here, so attempting an edit would fail the fixture.
  int host[2], saved = dup(STDIN_FILENO);
  assert(saved >= 0 && pipe(host) == 0);
  assert(dup2(host[0], STDIN_FILENO) == STDIN_FILENO);
  NSDictionary *fill = @{@"expectedPid": @42, @"fill": identity, @"text": @"new"};
  Outcome pending = sendFieldText(fill, nowMs() + 100);
  assert(dup2(saved, STDIN_FILENO) == STDIN_FILENO);
  close(saved);
  close(host[0]);
  close(host[1]);
  assert(field.selections == 1 && [pending.delivery isEqual:@"unconfirmed"]);
  assert([pending.failure.reason isEqual:@"edit-unconfirmed"]);
  field.pid = 43;
  assert(!focusedField(42, identity));
  field.pid = 42;
  field.traits |= 1ULL << 24;
  assert(!focusedField(42, identity));
  responder = [TestField new];
  responder.pid = 42;
  responder.axIdentifier = @"name";
  responder.traits = 1ULL << 21;
  assert(!stillFocused(field, 42, identity));
  responder = nil;
}

static long failedAttribute;
static int failureCode, childReads;

static int dialogRead(CFTypeRef ref, long attribute, CFTypeRef *value) {
  assert(ref == (__bridge CFTypeRef)AXElement.class);
  if (attribute == 1) childReads++;
  if (attribute == failedAttribute && (attribute != 1 || childReads == 2)) return failureCode;
  if (attribute == 1) *value = CFBridgingRetain(@[AXElement.class]);
  else if (attribute == 2) *value = CFBridgingRetain(@0);
  else if (attribute == 5003) *value = CFBridgingRetain(@"UIView");
  else return -25205;
  return 0;
}

static id quietApp(long attribute, int code) {
  failedAttribute = attribute;
  failureCode = code;
  childReads = 0;
  return readDialogTree(@"dev.app", CGSizeMake(390, 844), nil, (DialogAttributes){1, 2, 3});
}

static void verifyAlertAbsence(void) {
  copyAttribute = dialogRead;
  assert(quietApp(0, 0) == NSNull.null);
  for (NSNumber *key in @[@1, @2, @5003]) {
    assert(!quietApp(key.longValue, -25204));
    assert(!quietApp(key.longValue, 0));
    assert(quietApp(key.longValue, -25205) == NSNull.null);
    assert(quietApp(key.longValue, -25212) == NSNull.null);
  }
  copyAttribute = NULL;
}

int main(void) {
  @autoreleasepool {
    verifyFieldIdentity();
    verifyAlertAbsence();
    verifyDispatch();
    TestDisplay *display = [TestDisplay new];
    TestDisplay *secondary = [TestDisplay new];
    assert(!displayRefusal(display, @[display]));
    assert(displayRefusal(display, @[]));
    assert(displayRefusal(nil, @[display]));
    assert(displayRefusal(display, @[display, [NSObject new]]));
    assert(displayRefusal(display, @[display, secondary]));
    assert(displayRefusal(display, @[secondary, display]));
    assert(displayRefusal(display, @[secondary]));
    secondary.displayType = 1;
    assert(!displayRefusal(display, @[display, secondary]));
    assert(!displayRotation([NSObject new]));
    assert(![@"rot0" isEqual:displayRotation(display)]);
    for (NSString *rotation in @[@"rot0", @"rot90", @"rot180", @"rot270", @"unknown", @"rot0"]) {
      display.nextOrientation = rotation;
      assert([@"rot0" isEqual:displayRotation(display)] == [rotation isEqual:@"rot0"]);
      assert([@"rot90" isEqual:displayRotation(display)] == [rotation isEqual:@"rot90"]);
      assert([@"rot270" isEqual:displayRotation(display)] == [rotation isEqual:@"rot270"]);
    }

    assert(supportsLegacyTouch((NSOperatingSystemVersion){26, 2, 0}));
    assert(supportsLegacyTouch((NSOperatingSystemVersion){26, 5, 0}));
    assert(!supportsLegacyTouch((NSOperatingSystemVersion){26, 4, 0}));
    assert(!supportsLegacyTouch((NSOperatingSystemVersion){27, 0, 0}));
    hid.copyServices = copyServices;
    hid.copyServiceProperty = property;
    hid.getServiceRegistryID = registryID;
    NSDictionary *integrated = @{@"PrimaryUsagePage": @13, @"PrimaryUsage": @4,
      @"Built-In": @1, @"DisplayIntegrated": @1, @"registryID": @27};
    assert(touchscreenSender(@[integrated], nil) == 27);
    assert(!touchscreenSender(@[integrated], @"main"));
    NSMutableDictionary *second = integrated.mutableCopy;
    second[@"Transport"] = @"CoreDevice";
    second[@"registryID"] = @42;
    assert(!touchscreenSender(@[integrated, second], nil));
    assert(!touchscreenSender(@[second, integrated], nil));
    [second removeObjectForKey:@"registryID"];
    assert(!touchscreenSender(@[second, integrated], nil));
    second[@"registryID"] = @42;
    second[@"Built-In"] = @0;
    assert(!touchscreenSender(@[second], nil));
    second[@"displayUUID"] = @"panel";
    assert(touchscreenSender(@[integrated, second], @"panel") == 42);
    assert(!touchscreenSender(@[integrated, second], @"wrong"));
    NSMutableDictionary *panel = second.mutableCopy;
    [panel removeObjectForKey:@"Transport"];
    panel[@"registryID"] = @17;
    assert(touchscreenSender(@[panel], @"panel") == 17);
    second[@"Transport"] = @"USB";
    assert(!touchscreenSender(@[panel, second], @"panel"));
    assert(!touchscreenSender(@[second, panel], @"panel"));
    second[@"Transport"] = @1;
    assert(!touchscreenSender(@[panel, second], @"panel"));
    panel[@"Transport"] = @"CoreDevice";
    second[@"Transport"] = @"CoreDevice";
    assert(touchscreenSender(@[second, panel], @"panel") == 17);
    [panel removeObjectForKey:@"DisplayIntegrated"];
    [panel removeObjectForKey:@"displayUUID"];
    assert(!touchscreenSender(@[panel], nil));
    panel[@"Built-In"] = @1;
    assert(touchscreenSender(@[panel], nil) == 17);
    assert(!touchscreenSender(@[panel], @"main"));
    panel[@"DisplayIntegrated"] = @0;
    assert(!touchscreenSender(@[panel], nil));
    panel[@"DisplayIntegrated"] = @1;
    assert(touchscreenSender(@[panel], nil) == 17);
    panel[@"displayUUID"] = @"main";
    assert(!touchscreenSender(@[panel], nil));
    assert(!touchscreenSender(@[panel], @"other"));
    assert(touchscreenSender(@[panel], @"main") == 17);

    atomic_store(&shared.expected, 42);
    atomic_store(&shared.front, 42);
    atomic_store(&shared.frontAt, 1000);
    assert(frontDelayMs(1035) == 5 && frontDelayMs(1045) == 0);
    assert(!admitFront(50).reason);
    assert([admitFront(80).reason isEqual:@"foreground-unproven"]);
    atomic_store(&shared.front, 43);
    assert([admitFront(1).reason isEqual:@"foreground-changed"]);
    atomic_store(&shared.front, 42);

    for (int confirmed = 0; confirmed <= 1; confirmed++) {
      frontDone = dispatch_semaphore_create(0);
      reading = dispatch_semaphore_create(0);
      resumeRead = dispatch_semaphore_create(0);
      atomic_store(&finished, false);
      atomic_store(&shared.frontAt, nowMs() - 150);
      assert(start(watchFront, NULL));
      dispatch_semaphore_wait(reading, DISPATCH_TIME_FOREVER);
      Failure stale = stopReason(nowMs());
      assert([stale.reason isEqual:@"foreground-unproven"]);
      Outcome outcome = confirmed ? (Outcome){.delivery = @"complete"}
                                  : (Outcome){.delivery = @"cancelled", .failure = stale};
      stopWatchers(outcome);
      assert(atomic_load(&finished));
      assert(atomic_load(&shared.stop) == confirmed);
      dispatch_semaphore_signal(resumeRead);
      assert(!dispatch_group_wait(watchers, DISPATCH_TIME_FOREVER));
      atomic_store(&shared.stop, false);
      atomic_store(&shared.front, 42);
    }
    atomic_store(&shared.frontAt, nowMs());
    assert(!stopReason(nowMs()).reason);
    atomic_store(&shared.front, 43);
    assert([stopReason(nowMs()).reason isEqual:@"foreground-changed"]);

    DeliveryObserver *listener = [DeliveryObserver new];
    shared.fingers = 2;
    atomic_store(&shared.expected, 42);
    observer = listener;
    hid.dispatchEvent = staleReceipt;
    reportsTouchDown = YES;
    [listener touchUpOccuredForIdentifier:7 detached:NO context:0 pid:42];
    assert(!atomic_load(&shared.lifted));
    Occurrence *event = [Occurrence new];
    event.pid = 42;
    event.kind = 1;
    const uint64_t beforeDown = atomic_load(&deliveryEpoch);
    event.touchIdentifier = 71;
    dispatchBoundary(NULL, (__bridge CFTypeRef)event, NO);
    [listener receive:event epoch:beforeDown];
    assert(shared.hand.count == 0);
    event.touchIdentifier = 90;
    [listener touchDeliveryDidObserveOccurrence:event];
    [listener touchDeliveryDidObserveOccurrence:event];
    assert(!atomic_load(&shared.allDown));
    event.touchIdentifier = 80;
    [listener touchDeliveryDidObserveOccurrence:event];
    assert(atomic_load(&shared.allDown));
    event.kind = 2;
    event.touchIdentifier = 90;
    const uint64_t beforeLift = atomic_load(&deliveryEpoch);
    dispatchBoundary(NULL, (__bridge CFTypeRef)event, YES);
    [listener receive:event epoch:beforeLift];
    assert(shared.hand.lifted == 0);
    event.touchIdentifier = 80;
    [listener touchDeliveryDidObserveOccurrence:event];
    event.touchIdentifier = 70;
    [listener touchDeliveryDidObserveOccurrence:event];
    assert(!atomic_load(&shared.lifted));
    event.touchIdentifier = 90;
    [listener touchDeliveryDidObserveOccurrence:event];
    assert(atomic_load(&shared.lifted));

    shared.hand = (ContactReceipts){0};
    atomic_store(&shared.lifted, false);
    atomic_store(&shared.allDown, false);
    atomic_store(&shared.lifting, false);
    event.kind = 1;
    event.touchIdentifier = 0;
    [listener touchDeliveryDidObserveOccurrence:event];
    assert(!atomic_load(&shared.allDown));
    [listener touchDeliveryDidObserveOccurrence:event];
    assert(atomic_load(&shared.allDown));
    event.kind = 2;
    [listener touchDeliveryDidObserveOccurrence:event];
    assert(!shared.hand.anonymousLifts);
    atomic_store(&shared.lifting, true);
    [listener touchDeliveryDidObserveOccurrence:event];
    assert(!atomic_load(&shared.lifted));
    [listener touchDeliveryDidObserveOccurrence:event];
    assert(atomic_load(&shared.lifted));
    shared.hand = (ContactReceipts){0};
    atomic_store(&shared.lifting, false);
    atomic_store(&shared.lifted, false);
    atomic_store(&shared.allDown, false);
    reportsTouchDown = NO;
    [listener touchUpOccuredForIdentifier:0 detached:NO context:0 pid:42];
    assert(shared.hand.anonymousLifts == 0);
    atomic_store(&shared.lifting, true);
    [listener touchUpOccuredForIdentifier:7 detached:NO context:0 pid:13];
    assert(!atomic_load(&shared.lifted) && atomic_load(&shared.stranger) == 13);
    atomic_store(&shared.stranger, 0);
    [listener touchUpOccuredForIdentifier:7 detached:NO context:0 pid:42];
    [listener touchUpOccuredForIdentifier:7 detached:NO context:0 pid:42];
    assert(!atomic_load(&shared.lifted));
    [listener touchUpOccuredForIdentifier:8 detached:NO context:0 pid:42];
    assert(atomic_load(&shared.lifted) && !atomic_load(&shared.allDown));

    size_t count = 0;
    CGSize screen = CGSizeMake(390, 844);
    Position left = panelPosition(230.25, 115.75, screen, @"rot90");
    Position right = panelPosition(230.25, 115.75, screen, @"rot270");
    assert(left.x == 115.75 && left.y == 613.75);
    assert(right.x == 274.25 && right.y == 230.25);
    NSMutableDictionary *tapPlan = [@{@"points":@[@[@0,@10,@20],@[@20,@10,@20]], @"expectedPid":@13} mutableCopy];
    ContactFrame *plainTap = parsePlan(tapPlan, screen, &count);
    assert(plainTap && count == 2);
    free(plainTap);
    NSMutableDictionary *rotated = [tapPlan mutableCopy];
    rotated[@"rotation"] = @"rot90";
    ContactFrame *tap = parsePlan(rotated, screen, &count);
    assert(tap && count == 2);
    free(tap);
    rotated[@"points"] = @[@[@0,@10,@20],@[@800,@10,@20]];
    ContactFrame *hold = parsePlan(rotated, screen, &count);
    assert(hold && count == 2 && hold[1].ms == 800);
    free(hold);
    rotated[@"rotation"] = @"rot180";
    assert(!parsePlan(rotated, screen, &count));
    rotated[@"rotation"] = @"rot270";
    rotated[@"points"] = @[@[@0,@10,@20],@[@20,@11,@20]];
    assert(!parsePlan(rotated, screen, &count));
    rotated[@"viewport"] = @[@844,@390];
    ContactFrame *swipe = parsePlan(rotated, screen, &count);
    assert(swipe && count == 2);
    assert(swipe[0].positions[0].x == 370 && swipe[1].positions[0].y == 11);
    free(swipe);
    rotated[@"rotation"] = @"rot90";
    rotated[@"points"] = @[@[@0,@0,@20,@500,@200],@[@100,@30,@40,@510,@205]];
    ContactFrame *turnedPair = parsePlan(rotated, screen, &count);
    assert(turnedPair && turnedPair[0].positions[0].y < 844 && turnedPair[0].positions[0].y > 843);
    assert(turnedPair[1].positions[1].x == 205 && turnedPair[1].positions[1].y == 334);
    free(turnedPair);
    rotated[@"viewport"] = @[@390,@844];
    assert(!parsePlan(rotated, screen, &count));
    for (NSNumber *badPid in @[@YES, @0, @1.5]) {
      tapPlan[@"expectedPid"] = badPid;
      assert(!parsePlan(tapPlan, screen, &count));
    }
    NSArray *pair = @[@0,@10,@20,@30,@40];
    NSArray *end = @[@100,@20,@20,@30,@10];
    NSMutableDictionary *plan = [@{@"points":@[pair,end], @"expectedPid":@42} mutableCopy];
    ContactFrame *parsed = parsePlan(plan, screen, &count);
    assert(parsed && count == 2 && parsed[0].fingers == 2 && parsed[1].positions[1].y == 10);
    free(parsed);
    plan[@"settled"] = @YES;
    assert(!parsePlan(plan, screen, &count));
    [plan removeObjectForKey:@"settled"];
    for (NSArray *bad in @[@[@100,@20,@20], @[@100,@20,@20,@390,@10], @[@100,@20,@20,@30]]) {
      plan[@"points"] = @[pair,bad];
      assert(!parsePlan(plan, screen, &count));
    }
  }
  return 0;
}
