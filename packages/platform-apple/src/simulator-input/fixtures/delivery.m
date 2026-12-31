#import <Foundation/Foundation.h>
// The macOS Apple Event registry already declares typeText.
#define typeText simulatorTypeText
#define main simulatorInputMain
#import "SimulatorInput.m"
#undef main
#undef typeText
#include <assert.h>

@interface TestDisplay : NSObject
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

static CFTypeRef property(CFTypeRef service, CFStringRef key) {
  NSDictionary *properties = (__bridge NSDictionary *)service;
  return CFBridgingRetain(properties[(__bridge NSString *)key]);
}

static int failOnce(CFTypeRef element, long attribute, CFTypeRef *value) {
  (void)element, (void)attribute, (void)value;
  assert(atomic_load(&shared.askedAt) > 0);
  atomic_store(&finished, true);
  return -25204;
}

int main(void) {
  @autoreleasepool {
    TestDisplay *display = [TestDisplay new];
    assert(!displayRotation([NSObject new]));
    assert(![@"rot0" isEqual:displayRotation(display)]);
    for (NSString *rotation in @[@"rot0", @"rot90", @"rot180", @"rot270", @"unknown", @"rot0"]) {
      display.nextOrientation = rotation;
      assert([@"rot0" isEqual:displayRotation(display)] == [rotation isEqual:@"rot0"]);
      assert([@"rot90" isEqual:displayRotation(display)] == [rotation isEqual:@"rot90"]);
      assert([@"rot270" isEqual:displayRotation(display)] == [rotation isEqual:@"rot270"]);
    }
    assert([permissionSubject(@"Allow “Calendar” to use your location?") isEqual:@"Calendar"]);
    assert([permissionSubject(@"“FlowFixture” Would Like to Send You Notifications") isEqual:@"FlowFixture"]);
    assert(!permissionSubject(@"Open “Calendar” in another app?"));
    assert(!permissionSubject(@"Allow “Calendar” and “Other” to use your location?"));
    assert(!permissionSubject(@"Allow “Calendar” access?"));
    assert(!permissionSubject(@"Allow “” to use your location?"));
    assert(!permissionSubject(@"Allow “Calendar"));
    assert(showsPlaceholder(@"Name", @"Name") && showsPlaceholder(@" Name\n", @"Name "));
    assert(showsPlaceholder(@"Text input field", nil));
    assert(!showsPlaceholder(@"Ada", @"Name") && !showsPlaceholder(@"Ada", nil));
    assert(!showsPlaceholder(@" ", @" ") && !showsPlaceholder(@"Text input field 2", nil));

    copyAttribute = failOnce;
    watchApp((void *)CFBridgingRetain([NSObject new]));
    assert(atomic_load(&shared.failedReads) == 1 && atomic_load(&shared.answers) == 0);
    assert(atomic_load(&shared.askedAt) == -1);

    hid.copyServiceProperty = property;
    NSDictionary *boot = @{@"Transport": @"CoreDevice", @"Built-In": @1};
    assert(servesDisplay((__bridge CFTypeRef)boot, nil));
    assert(!servesDisplay((__bridge CFTypeRef)boot, @"main"));
    assert(!servesDisplay((__bridge CFTypeRef)@{@"Built-In": @1}, nil));
    assert(!servesDisplay((__bridge CFTypeRef)@{@"Transport": @"CoreDevice"}, nil));
    NSMutableDictionary *panel = boot.mutableCopy;
    panel[@"DisplayIntegrated"] = @0;
    assert(!servesDisplay((__bridge CFTypeRef)panel, nil));
    panel[@"DisplayIntegrated"] = @1;
    assert(servesDisplay((__bridge CFTypeRef)panel, nil));
    panel[@"displayUUID"] = @"main";
    assert(!servesDisplay((__bridge CFTypeRef)panel, nil));
    assert(!servesDisplay((__bridge CFTypeRef)panel, @"other"));
    assert(servesDisplay((__bridge CFTypeRef)panel, @"main"));

    DeliveryObserver *listener = [DeliveryObserver new];
    shared.fingers = 2;
    atomic_store(&shared.expected, 13);
    atomic_store(&shared.receiver, 42);
    atomic_store(&shared.observing, true);
    reportsTouchDown = YES;
    [listener touchUpOccuredForIdentifier:7 detached:NO context:0 pid:42];
    assert(!atomic_load(&shared.lifted));
    Occurrence *event = [Occurrence new];
    event.pid = 42;
    event.kind = 1;
    event.touchIdentifier = 90;
    [listener touchDeliveryDidObserveOccurrence:event];
    [listener touchDeliveryDidObserveOccurrence:event];
    assert(!atomic_load(&shared.allDown));
    event.touchIdentifier = 80;
    [listener touchDeliveryDidObserveOccurrence:event];
    assert(atomic_load(&shared.allDown));
    atomic_store(&shared.lifting, true);
    event.kind = 2;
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
    NSMutableDictionary *copyPlan = [@{@"points":@[@[@0,@10,@20],@[@20,@10,@20]], @"expectedPid":@13, @"sharingPid":@42, @"settled":@NO} mutableCopy];
    ContactFrame *copyTap = parsePlan(copyPlan, screen, &count);
    assert(copyTap && count == 2);
    free(copyTap);
    NSMutableDictionary *rotated = [copyPlan mutableCopy];
    rotated[@"rotation"] = @"rot90";
    assert(!parsePlan(rotated, screen, &count));
    [rotated removeObjectForKey:@"sharingPid"];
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
    rotated[@"settled"] = @YES;
    ContactFrame *swipe = parsePlan(rotated, screen, &count);
    assert(swipe && count == 2);
    assert(swipe[0].positions[0].x == 370 && swipe[1].positions[0].y == 11);
    free(swipe);
    rotated[@"rotation"] = @"rot90";
    rotated[@"settled"] = @NO;
    rotated[@"points"] = @[@[@0,@0,@20,@500,@200],@[@100,@30,@40,@510,@205]];
    ContactFrame *turnedPair = parsePlan(rotated, screen, &count);
    assert(turnedPair && turnedPair[0].positions[0].y < 844 && turnedPair[0].positions[0].y > 843);
    assert(turnedPair[1].positions[1].x == 205 && turnedPair[1].positions[1].y == 334);
    free(turnedPair);
    rotated[@"viewport"] = @[@390,@844];
    assert(!parsePlan(rotated, screen, &count));
    for (NSNumber *badPid in @[@13, @0, @1.5]) {
      copyPlan[@"sharingPid"] = badPid;
      assert(!parsePlan(copyPlan, screen, &count));
    }
    copyPlan[@"sharingPid"] = @42;
    for (NSArray *badEnd in @[@[@20,@50,@20], @[@500,@10,@20]]) {
      copyPlan[@"points"] = @[@[@0,@10,@20],badEnd];
      assert(!parsePlan(copyPlan, screen, &count));
    }
    NSArray *pair = @[@0,@10,@20,@30,@40];
    NSArray *end = @[@100,@20,@20,@30,@10];
    NSMutableDictionary *plan = [@{@"points":@[pair,end], @"expectedPid":@42, @"settled":@NO} mutableCopy];
    ContactFrame *parsed = parsePlan(plan, screen, &count);
    assert(parsed && count == 2 && parsed[0].fingers == 2 && parsed[1].positions[1].y == 10);
    free(parsed);
    plan[@"settled"] = @YES;
    assert(!parsePlan(plan, screen, &count));
    plan[@"settled"] = @NO;
    for (NSArray *bad in @[@[@100,@20,@20], @[@100,@20,@20,@390,@10], @[@100,@20,@20,@30]]) {
      plan[@"points"] = @[pair,bad];
      assert(!parsePlan(plan, screen, &count));
    }
  }
  return 0;
}
