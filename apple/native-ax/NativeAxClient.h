#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

/// The native bridge client reads application elements directly through AXRuntime.
@interface NativeAxElement : NSObject
+ (nullable instancetype)elementWithProcessIdentifier:(pid_t)pid;
- (nullable void *)AXUIElement;
@end

@interface NativeAxClient : NSObject
- (nullable instancetype)initForRemoteAccess;
- (nullable id)userTestingSnapshotForElement:(id)element
                                     options:(NSDictionary<NSString *, id> *)options
                                       error:(NSError **)error;
@end

/// Snapshot defaults for the native reader.
NSDictionary<NSString *, id> *NativeAxDefaultSnapshotParameters(void);
/// Maps `XC_kAXXC…` names to the runtime's attribute numbers. A name the runtime does not know is left out.
NSArray<NSNumber *> *NativeAxAttributeNumbers(NSArray<NSString *> *names);

NS_ASSUME_NONNULL_END
