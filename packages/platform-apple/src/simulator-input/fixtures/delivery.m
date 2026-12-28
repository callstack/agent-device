#import <Foundation/Foundation.h>
// The macOS Apple Event registry already declares typeText.
#define typeText simulatorTypeText
#define main simulatorInputMain
#import "SimulatorInput.m"
#undef main
#undef typeText
#include <assert.h>

static CFTypeRef property(CFTypeRef service, CFStringRef key) {
  NSDictionary *properties = (__bridge NSDictionary *)service;
  return CFBridgingRetain(properties[(__bridge NSString *)key]);
}

int main(void) {
  @autoreleasepool {
    copyProperty = property;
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
    atomic_store(&shared.expected, 42);
    atomic_store(&shared.observing, true);
    reportsTouchDown = YES;
    [listener touchUpOccuredForIdentifier:7 detached:NO context:0 pid:42];
    assert(!atomic_load(&shared.lifted));
    reportsTouchDown = NO;
    [listener touchUpOccuredForIdentifier:7 detached:NO context:0 pid:43];
    assert(!atomic_load(&shared.lifted) && atomic_load(&shared.stranger) == 43);
    atomic_store(&shared.stranger, 0);
    [listener touchUpOccuredForIdentifier:7 detached:NO context:0 pid:42];
    assert(atomic_load(&shared.lifted) && !atomic_load(&shared.receipts));
  }
  return 0;
}
