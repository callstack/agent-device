#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

/// One read of the focused text input through AXRuntime.
@interface RunnerAXTextInputRead : NSObject

/// The accessibility identifier, or the empty string when the input has none.
@property(nonatomic, readonly) NSString *identifier;
/// The input's accessibility value. Nil when the input reports no string value.
@property(nonatomic, readonly, nullable) NSString *value;
/// The input's frame in screen points.
@property(nonatomic, readonly) CGRect frame;

@end

/// The text input that holds keyboard focus in one application, reached through the private
/// AXRuntime `AXElement` class. Simulator only: on a physical device AXRuntime reports no
/// application to the runner.
@interface RunnerAXFocusedTextInput : NSObject

/// The first responder of the primary application, when that application runs as
/// `processIdentifier` and its first responder accepts text entry. Nil with `failure` unset when
/// the first responder is not a text input of that process. Nil with `failure` set when AXRuntime
/// is unusable: the element class or `primaryApp` is missing, or the lookup raised.
+ (nullable RunnerAXFocusedTextInput *)lookUpForProcessIdentifier:(pid_t)processIdentifier
                                                           failure:(NSString *_Nullable *_Nonnull)failure;

- (instancetype)init NS_UNAVAILABLE;

/// Reads the identifier, value, and frame of the same element, live. Nil when the read raised.
- (nullable RunnerAXTextInputRead *)read;

/// Replaces the input's whole value. NO when the call raised.
- (BOOL)replaceValue:(NSString *)value;

@end

NS_ASSUME_NONNULL_END
