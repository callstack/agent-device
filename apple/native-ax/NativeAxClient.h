#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

/// The two classes `SnapshotBridgeRuntime.m` looks up by name, implemented over AXRuntime alone. The
/// names are the bridge's lookup contract. No XCTest image provides them in this process.
@interface XCAccessibilityElement : NSObject
+ (nullable instancetype)elementWithProcessIdentifier:(pid_t)pid;
- (nullable void *)AXUIElement;
@end

@interface XCTAccessibilityFramework : NSObject
- (nullable instancetype)initForRemoteAccess;
- (nullable id)userTestingSnapshotForElement:(id)element
                                     options:(NSDictionary<NSString *, id> *)options
                                       error:(NSError **)error;
@end

/// The two functions the bridge resolves with `dlsym`.
NSDictionary<NSString *, id> *XCTDefaultSnapshotParameters(void);
/// Maps `XC_kAXXC…` names to the runtime's attribute numbers. A name the runtime does not know is left out.
NSArray<NSNumber *> *XCAXAccessibilityAttributesForStringAttributes(NSArray<NSString *> *names);

NS_ASSUME_NONNULL_END
