#import "SnapshotBridgeRuntime.h"
#import "SnapshotBridgeCapture.h"

#import <CoreGraphics/CoreGraphics.h>
#import <dlfcn.h>

static id primaryApplication;
static id systemApplicationElement;
// The screen frame stops being measurable once the primary app has been read this many times.
static NSUInteger systemFrameLostAfterReads;
// The primary app's window reads as windowed at exactly this primary-app read, full screen otherwise.
static NSUInteger windowedAtRead;
// The device reads as folded, with the app on the primary panel, at exactly this primary-app read.
static NSUInteger foldedAtRead;
static void showFoldedDevice(BOOL folded);
static id replacementApplication;
static NSUInteger captureCount;
static const NSUInteger childrenAttributeNumber = 5001;
static NSArray<NSNumber *> *requestedAttributes;
static NSUInteger primaryAppReads;
static NSString *captureScenario;

@interface AXElement : NSObject
@property(nonatomic) pid_t pid;
@property(nonatomic) CGRect frame;
@property(nonatomic, weak) AXElement *parent;
+ (id)primaryApp;
+ (id)systemApplication;
@end

static CGPoint probed;
@implementation AXElement
+ (id)elementWithAXUIElement:(CFTypeRef)element
{
  return (__bridge id)element;
}
+ (id)elementAtCoordinate:(CGPoint)point withVisualPadding:(BOOL)padding
{
  if (padding) abort();
  probed = point;
  if ([captureScenario isEqual:@"hit-none"]) return nil;
  return [captureScenario isEqual:@"hit-foreign"] ? systemApplicationElement : primaryApplication;
}
- (void *)elementRef
{
  return [captureScenario isEqual:@"hit-no-ref"] ? NULL : (__bridge void *)self;
}
+ (id)primaryApp
{
  primaryAppReads++;
  if (windowedAtRead > 0) {
    AXElement *app = primaryApplication;
    app.frame = primaryAppReads == windowedAtRead ? CGRectMake(223, 290, 375, 486) : CGRectMake(0, 0, 820, 1180);
  }
  if (foldedAtRead > 0) showFoldedDevice(primaryAppReads == foldedAtRead);
  return primaryApplication;
}
+ (id)systemApplication
{
  if (systemFrameLostAfterReads > 0 && primaryAppReads > systemFrameLostAfterReads) return nil;
  return systemApplicationElement;
}
@end

static AXElement *switchChild;

static int copyAtPoint(CFTypeRef app, float x, float y, CFTypeRef *value, bool viewHit)
{
  if (!app || !viewHit || x != (float)probed.x || y != (float)probed.y) abort();
  if ([captureScenario isEqual:@"hit-touch-null"]) return 0;
  if ([captureScenario isEqual:@"hit-touch-error"]) {
    *value = CFBridgingRetain(primaryApplication);
    return -1;
  }
  AXElement *receiver = [AXElement new];
  receiver.pid = [captureScenario isEqual:@"hit-touch-foreign"] ? 7 : 42;
  receiver.parent = switchChild ?: primaryApplication;
  if ([captureScenario isEqual:@"hit-touch-cycle"]) receiver.parent = receiver;
  if ([captureScenario isEqual:@"hit-touch-cover"]) receiver.parent = nil;
  *value = CFBridgingRetain([captureScenario isEqual:@"hit-touch-direct"] ? primaryApplication : receiver);
  return 0;
}

static CFTypeRef createApplication(pid_t pid) { return CFBridgingRetain([NSObject new]); }

// Equal exactly when the token is, like the AXUIElement references a native snapshot carries.
@interface FixtureElement : NSObject
@property(nonatomic) NSUInteger token;
@end
@implementation FixtureElement
- (BOOL)isEqual:(id)other { return [other isKindOfClass:FixtureElement.class] && [other token] == self.token; }
- (NSUInteger)hash { return self.token; }
@end

static NSDictionary *siblingNode(id element, NSString *label, NSArray *children)
{
  NSMutableDictionary *node = [@{
    @"UIAccessibilitySnapshotKeyAttributes": @{@2: label},
    @"UIAccessibilitySnapshotKeyChildren": children,
  } mutableCopy];
  if (element) node[@"UIAccessibilitySnapshotKeyElement"] = element;
  return node;
}

static NSArray *siblingNodes(NSString *scenario)
{
  FixtureElement *first = [FixtureElement new], *second = [FixtureElement new], *unrelated = [FixtureElement new];
  first.token = 1;
  unrelated.token = 3;
  second.token = [scenario isEqual:@"siblings-distinct-elements"] ? 2 : 1;
  if ([scenario isEqual:@"siblings-null-element"]) first = second = (id)[NSNull null];
  if ([scenario isEqual:@"siblings-no-element"]) first = second = nil;
  BOOL nested = [scenario isEqual:@"siblings-changed-descendants"];
  NSDictionary *one = siblingNode(first, @"Dictate", nested ? @[siblingNode(nil, @"idle", @[])] : @[]);
  NSDictionary *other = siblingNode(second, [scenario isEqual:@"siblings-changed-content"] ? @"Stop" : @"Dictate",
                                    nested ? @[siblingNode(nil, @"listening", @[])] : @[]);
  if ([scenario isEqual:@"siblings-two-parents"]) {
    return @[siblingNode(nil, @"left", @[one]), siblingNode(nil, @"right", @[other])];
  }
  // One element read as two contents: neither is known to be current, so the repeat stays ambiguous.
  if ([scenario isEqual:@"siblings-changed-and-back"]) return @[one, siblingNode(first, @"Stop", @[]), other];
  return @[one, siblingNode(unrelated, @"Search", @[]), other];
}

static id snapshot(id element, NSDictionary *options, NSError **error)
{
  captureCount++;
  if ([captureScenario hasPrefix:@"hit-"]) {
    if ([captureScenario isEqual:@"hit-lost"]) primaryApplication = systemApplicationElement;
    if ([captureScenario isEqual:@"hit-empty"]) return @{};
    if (switchChild) {
      NSString *identifier = [captureScenario isEqual:@"hit-touch-switch-unidentified"] ? @"" : @"flight";
      NSDictionary *owner = @{@0: @"SwiftUI.AccessibilityNode", @2: @"Airplane mode", @5: identifier, @6: [NSObject new], @7: @40};
      if (![options[@"maxDepth"] isEqual:@2]) return @{@"UIAccessibilitySnapshotKeyAttributes": owner};
      NSMutableDictionary *attributes = [@{@0: @"UISwitch"} mutableCopy];
      if ([captureScenario isEqual:@"hit-touch-switch-button"]) attributes[@0] = @"UIButton";
      if ([captureScenario isEqual:@"hit-touch-switch-labelled"]) attributes[@2] = @"Other";
      if ([captureScenario isEqual:@"hit-touch-switch-identified"]) attributes[@5] = @"other";
      id ref = [captureScenario isEqual:@"hit-touch-switch-other"] ? [AXElement new] : switchChild;
      NSDictionary *child = @{@"UIAccessibilitySnapshotKeyAttributes":attributes, @"UIAccessibilitySnapshotKeyElement":ref};
      NSString *text = [captureScenario isEqual:@"hit-touch-switch-label-mismatch"] ? @"Other" : @"Airplane mode";
      NSDictionary *label = @{@"UIAccessibilitySnapshotKeyAttributes":@{@0:@"SwiftUI.AccessibilityNode",@2:text}};
      NSArray *children = @[label, child];
      if ([captureScenario isEqual:@"hit-touch-switch-ambiguous"]) children = @[child, child];
      if ([captureScenario isEqual:@"hit-touch-switch-sole"]) children = @[child];
      return @{@"UIAccessibilitySnapshotKeyAttributes":owner, @"UIAccessibilitySnapshotKeyElement":element,
               @"UIAccessibilitySnapshotKeyChildren":children, @"UIAccessibilitySnapshotKeyChildrenCount":@(children.count)};
    }
    return @{@"UIAccessibilitySnapshotKeyAttributes": @{@0: @"UIButton", @6: [NSObject new]}};
  }
  requestedAttributes = options[@"attributes"];
  if ([captureScenario isEqual:@"runtime-budget"]) {
    BOOL root = ![element isKindOfClass:NSNumber.class];
    NSMutableArray *children = [NSMutableArray array];
    for (NSUInteger i = 0; i < (root ? 80 : 1); i++) [children addObject:@{
        @"UIAccessibilitySnapshotKeyAttributes": @{}, @"UIAccessibilitySnapshotKeyChildren": @[],
        @"UIAccessibilitySnapshotKeyElement": @(i), @"UIAccessibilitySnapshotKeyChildrenCount": @(root ? 1 : 0)}];
    return @{@"UIAccessibilitySnapshotKeyAttributes": @{}, @"UIAccessibilitySnapshotKeyChildren": children};
  }
  if ([captureScenario isEqual:@"rejected"]) {
    if (error) *error = [NSError errorWithDomain:@"AX" code:-25201 userInfo:@{@"accessibility-error": @(-25201)}];
    return nil;
  }
  if ([captureScenario isEqual:@"unavailable"]) {
    if (error) *error = [NSError errorWithDomain:@"unavailable" code:5
        userInfo:@{NSLocalizedDescriptionKey:@"Error kAXErrorIllegalArgument"}];
    return nil;
  }
  if ([captureScenario hasPrefix:@"siblings-"]) {
    return @{@"UIAccessibilitySnapshotKeyAttributes": @{@2: @"fixture app"},
             @"UIAccessibilitySnapshotKeyElement": element,
             @"UIAccessibilitySnapshotKeyChildren": siblingNodes(captureScenario)};
  }
  if ([captureScenario hasPrefix:@"wide-"] || [captureScenario isEqual:@"zero-depth"]) {
    NSMutableArray *children = [NSMutableArray array];
    NSUInteger limit = [options[@"maxChildren"] unsignedIntegerValue];
    if ([captureScenario hasSuffix:@"continuation"] && captureCount == 1) limit = 0;
    for (NSUInteger i = 0; i < MIN(10, limit); i++) {
      [children addObject:@{@"UIAccessibilitySnapshotKeyAttributes": @{@2: @(i).stringValue},
                            @"UIAccessibilitySnapshotKeyChildren": @[]}];
    }
    return @{@"UIAccessibilitySnapshotKeyAttributes": @{@2: @"fixture app"},
             @"UIAccessibilitySnapshotKeyElement": element,
             @"UIAccessibilitySnapshotKeyChildrenCount": @10,
             @"UIAccessibilitySnapshotKeyChildren": children};
  }
  if ([captureScenario hasPrefix:@"depth-"]) {
    NSUInteger requested = [options[@"maxDepth"] unsignedIntegerValue];
    if (requested > 4) {
      if (error) *error = [NSError errorWithDomain:@"AX" code:-25201 userInfo:@{@"accessibility-error": @(-25201)}];
      if ([captureScenario isEqual:@"depth-timeout"]) {
        if (error) *error = [NSError errorWithDomain:@"AX" code:-25216 userInfo:nil];
      }
      return nil;
    }
    NSUInteger level = [element isKindOfClass:NSNumber.class] ? [element unsignedIntegerValue] : 0;
    NSMutableDictionary *tree = nil;
    for (NSInteger i = MIN(level + requested, 7) - 1; i >= (NSInteger)level; i--) {
      tree = [@{@"UIAccessibilitySnapshotKeyAttributes": @{@2: @(i).stringValue},
                @"UIAccessibilitySnapshotKeyElement": @(i),
                @"UIAccessibilitySnapshotKeyChildrenCount": @(i < 6 ? 1 : 0),
                @"UIAccessibilitySnapshotKeyChildren": tree ? @[tree] : @[]} mutableCopy];
    }
    if ([@[@"depth-missing-element", @"depth-null-element", @"depth-missing-count", @"depth-invalid-count", @"depth-fractional-count", @"depth-nan-count", @"depth-negative-count"] containsObject:captureScenario] || ([captureScenario isEqual:@"depth-continuation-count"] && level > 0)) {
      NSMutableDictionary *frontier = tree;
      while ([frontier[@"UIAccessibilitySnapshotKeyChildren"] count]) frontier = [frontier[@"UIAccessibilitySnapshotKeyChildren"] firstObject];
      if ([captureScenario isEqual:@"depth-missing-element"]) [frontier removeObjectForKey:@"UIAccessibilitySnapshotKeyElement"];
      else if ([captureScenario isEqual:@"depth-null-element"]) frontier[@"UIAccessibilitySnapshotKeyElement"] = [NSNull null];
      else if ([captureScenario isEqual:@"depth-missing-count"] || [captureScenario isEqual:@"depth-continuation-count"]) [frontier removeObjectForKey:@"UIAccessibilitySnapshotKeyChildrenCount"];
      else frontier[@"UIAccessibilitySnapshotKeyChildrenCount"] = [captureScenario isEqual:@"depth-fractional-count"] ? @0.5 : [captureScenario isEqual:@"depth-nan-count"] ? @(NAN) : [captureScenario isEqual:@"depth-negative-count"] ? @(-1) : [NSNull null];
    }
    if ([captureScenario isEqual:@"depth-incomplete"] && level > 0) tree[@"UIAccessibilitySnapshotKeyChildren"] = @[];
    if ([captureScenario isEqual:@"depth-malformed-continuation"] && level > 0) tree[@"UIAccessibilitySnapshotKeyChildren"] = @"not an array";
    if ([captureScenario isEqual:@"depth-owner-change"] && level > 0) primaryApplication = replacementApplication;
    return tree;
  }
  if ([captureScenario isEqual:@"owner-lost-failed-read"]) {
    // The app loses the screen during a read that returns no tree.
    primaryApplication = replacementApplication;
    if (error) *error = [NSError errorWithDomain:@"unavailable" code:5 userInfo:nil];
    return nil;
  }
  if ([captureScenario isEqual:@"owner-lost-before-dimming"]) {
    // The app loses the screen during a read whose tree holds a dimming view; probing it would be a
    // native read of an app that no longer owns the screen.
    primaryApplication = replacementApplication;
    return @{ @"UIAccessibilitySnapshotKeyAttributes": @{ @0: @"UIDimmingView", @2: @"fixture app" },
              @"UIAccessibilitySnapshotKeyElement": element,
              @"UIAccessibilitySnapshotKeyChildren": @[] };
  }
  if ([captureScenario isEqual:@"proof-dimming"]) {
    // The dimming view's interaction probe is a native read of its own; the screen stops being
    // measurable during it, so only a proof taken after the probe can see that.
    if ([options[@"maxDepth"] isEqual:@0]) {
      systemApplicationElement = nil;
      return @{ @"UIAccessibilitySnapshotKeyAttributes": @{ @9: @YES } };
    }
    return @{ @"UIAccessibilitySnapshotKeyAttributes": @{ @0: @"UIDimmingView", @2: @"fixture app" },
              @"UIAccessibilitySnapshotKeyElement": element,
              @"UIAccessibilitySnapshotKeyChildren": @[] };
  }
  if ([captureScenario hasPrefix:@"keyboard-"]) {
    // The responder read asks for one attribute of the app element alone.
    if ([options[@"maxDepth"] isEqual:@0]) {
      BOOL named = ![captureScenario isEqual:@"keyboard-no-responder"];
      return @{ @"UIAccessibilitySnapshotKeyAttributes": named ? @{ @11: [FixtureElement new] } : @{} };
    }
    // The numbers of the frame, automation type and traits attributes; 19 is a keyboard, bit 21 is focus.
    BOOL focused = [captureScenario isEqual:@"keyboard-focused-input"];
    NSDictionary *input = @{ @"UIAccessibilitySnapshotKeyAttributes": @{ @8: @(focused ? 1ULL << 21 : 0) },
                             @"UIAccessibilitySnapshotKeyChildren": @[] };
    NSDictionary *window = @{ @"UIAccessibilitySnapshotKeyAttributes": @{ @6: [NSObject new], @7: @19 },
                              @"UIAccessibilitySnapshotKeyChildren": focused ? @[ input ] : @[] };
    return @{ @"UIAccessibilitySnapshotKeyAttributes": @{ @2: @"fixture app" },
              @"UIAccessibilitySnapshotKeyElement": element,
              @"UIAccessibilitySnapshotKeyChildrenCount": [captureScenario isEqual:@"keyboard-cut-tree"] ? @10 : @1,
              @"UIAccessibilitySnapshotKeyChildren": @[ window ] };
  }
  if (replacementApplication) primaryApplication = replacementApplication;
  if ([captureScenario hasPrefix:@"duo-"]) {
    // The dimming view's interaction probe is the last native read, after the acquisition's proof.
    BOOL dimming = [captureScenario isEqual:@"duo-folded-at-final-proof"];
    if (dimming && [options[@"maxDepth"] isEqual:@0]) return @{ @"UIAccessibilitySnapshotKeyAttributes": @{ @9: @YES } };
    return @{ @"UIAccessibilitySnapshotKeyAttributes": dimming ? @{ @0: @"UIDimmingView", @2: @"fixture app" } : @{ @2: @"fixture app" },
              @"UIAccessibilitySnapshotKeyElement": element,
              @"UIAccessibilitySnapshotKeyChildren": @[ @{ @"UIAccessibilitySnapshotKeyAttributes": @{ @6: [NSObject new] },
                                                           @"UIAccessibilitySnapshotKeyChildren": @[] } ] };
  }
  return @{ @"UIAccessibilitySnapshotKeyAttributes": @{ @2: @"fixture app" },
            @"UIAccessibilitySnapshotKeyChildren": @[] };
}
static int requestingClient;
static void setRequestingClient(int client) { requestingClient = client; }

static int copyAttribute(CFTypeRef element, int attribute, CFTypeRef parameter, CFTypeRef *value)
{
  NSDictionary *options = (__bridge NSDictionary *)parameter;
  if (requestingClient != 2 || attribute != 95006 || ![options[@"traverseFromParentsToChildren"] boolValue]) abort();
  requestingClient = 0;
  NSError *error = nil;
  id result = snapshot((__bridge id)element, options, &error);
  if (result) *value = CFBridgingRetain(result);
  return result ? 0 : (int)error.code;
}

@interface FixtureRuntime : BridgeRuntime
@end
// The panels an iOS 27.2 iPhone Duo Simulator reports; nil is a runtime that cannot measure them.
static NSArray<SnapshotBridgePanel *> *fixturePanels;
static NSUInteger panelReads;
static BOOL foldsDuringRead;
static void require(BOOL condition, NSString *message);
static BOOL turnsDuringRead;
static NSUInteger orientationReads;

static SnapshotBridgePanel *fixturePanel(CGSize points, BOOL primary, BOOL lit)
{
  SnapshotBridgePanel *panel = [SnapshotBridgePanel new];
  panel.displayId = primary ? 1 : 3;
  panel.points = points;
  panel.primary = primary;
  panel.lit = lit;
  return panel;
}

static void showFoldedDevice(BOOL folded)
{
  [systemApplicationElement setFrame:folded ? CGRectMake(0, 0, 466, 678) : CGRectMake(0, 0, 155.333, 226)];
  [primaryApplication setFrame:folded ? CGRectMake(0, 0, 466, 678) : CGRectMake(0, 0, 223, 317)];
  fixturePanels = @[ fixturePanel(CGSizeMake(466, 678), YES, folded), fixturePanel(CGSizeMake(669, 951), NO, !folded) ];
}

@implementation FixtureRuntime
- (NSArray<SnapshotBridgePanel *> *)builtInPanels
{
  panelReads++;
  if (foldsDuringRead && panelReads > 1) fixturePanels.firstObject.lit = YES;
  // Each read measures new panels, so a later read cannot change the panel that an earlier one accepted.
  NSMutableArray<SnapshotBridgePanel *> *panels = [NSMutableArray array];
  for (SnapshotBridgePanel *panel in fixturePanels) [panels addObject:fixturePanel(panel.points, panel.primary, panel.lit)];
  return fixturePanels ? panels : nil;
}
- (BOOL)contentIsTurnedOnPanel:(SnapshotBridgePanel *)panel
{
  require(panel.displayId == fixturePanels.lastObject.displayId, @"only the matched secondary panel may be asked for its orientation");
  orientationReads++;
  return [captureScenario hasPrefix:@"duo-turned"] != (turnsDuringRead && orientationReads > 1);
}
- (BOOL)assertAutomationMode:(BOOL)wanted { return YES; }
@end

static NSNumber *attributeNumber(NSString *name)
{
  if ([name isEqual:@"kAXXCParameterizedAttributeUserTestingSnapshotParameterized"]) return [captureScenario isEqual:@"client-attribute-missing"] ? nil : @95006;
  if ([name isEqual:@"kAXXCAttributeChildren"]) return @(childrenAttributeNumber);
  NSArray *attributes = @[@"ElementType", @"ElementBaseType", @"Label", @"Value", @"PlaceholderValue",
                          @"Identifier", @"Frame", @"AutomationType", @"Traits",
                          @"IsUserInteractionEnabled", @"VisiblePoint", @"ResponderElement"];
  for (NSUInteger i = 0; i < attributes.count; ++i)
    if ([name isEqual:[@"kAXXCAttribute" stringByAppendingString:attributes[i]]]) return @(i);
  return nil;
}
// The app window's own box, which turns with the interface while the AXRuntime frames stay upright.
static CGRect fixtureWindowFrame;
static uint32_t valueType(const void *value) { return CGRectIsEmpty(fixtureWindowFrame) ? 0 : 3; }
static Boolean valueGet(const void *value, uint32_t type, void *out)
{
  *(CGRect *)out = fixtureWindowFrame;
  return true;
}

// Stands in for CADisplay, BLSDisplayReference and BLSBacklight, so the real panel read runs here.
@interface FixtureDisplay : NSObject
@property(nonatomic) unsigned displayId;
@property(nonatomic) long displayType;
@property(nonatomic) CGSize nativeSize;
@property(nonatomic) unsigned long pointScale;
@property(nonatomic) long backlightState;
// CADisplay keeps the orientation it first read until an update, because the guest runs no run loop.
@property(nonatomic) id currentOrientation;
@property(nonatomic) id shownOrientation;
- (void)update;
@end
static BOOL displayCannotUpdate;
static NSUInteger displayUpdates;
static NSArray<FixtureDisplay *> *fixtureDisplays;
@implementation FixtureDisplay
- (void)update
{
  displayUpdates++;
  self.currentOrientation = [captureScenario isEqual:@"hit-turn"] && displayUpdates > 1 ? @"rot90" : self.shownOrientation;
}
- (BOOL)respondsToSelector:(SEL)selector
{
  return !(displayCannotUpdate && selector == @selector(update)) && [super respondsToSelector:selector];
}
+ (id)displays { return fixtureDisplays; }
+ (id)mainDisplay { return fixtureDisplays.firstObject; }
+ (id)referenceForCADisplay:(id)display { return display; }
+ (id)sharedBacklightForDisplay:(id)reference { return reference; }
@end

static FixtureDisplay *fixtureDisplay(unsigned displayId, long type, CGSize size, long backlight)
{
  FixtureDisplay *display = [FixtureDisplay new];
  display.displayId = displayId;
  display.displayType = type;
  display.nativeSize = size;
  display.pointScale = 3;
  display.backlightState = backlight;
  display.currentOrientation = @"rot0";
  display.shownOrientation = @"rot0";
  return display;
}

static NSString *unavailableClass;
static NSString *classWithoutSelectors;
Class fixtureLookUpClass(const char *name)
{
  if ([@(name) isEqual:unavailableClass]) return Nil;
  if ([@(name) isEqual:classWithoutSelectors]) return NSObject.class;
  BOOL panelClass = [@[@"CADisplay", @"BLSDisplayReference", @"BLSBacklight"] containsObject:@(name)];
  return panelClass ? FixtureDisplay.class : NSClassFromString(@(name));
}

static bool accessibilityEnabled;
static int enableCalls;
static bool isEnabled(void) { return accessibilityEnabled; }
static void setEnabled(bool value) { accessibilityEnabled = value; enableCalls++; }

void *fixtureDlopen(const char *path, int mode)
{
  if (strstr(path, "XCTest") || strstr(path, "XCTAutomationSupport") || strstr(path, "XCUIAutomation")) abort();
  return NULL;
}
void *fixtureDlsym(void *handle, const char *symbol)
{
  if (!strcmp(symbol, "_AXSApplicationAccessibilityEnabled")) return (void *)isEnabled;
  if (!strcmp(symbol, "_AXSApplicationAccessibilitySetEnabled")) return (void *)setEnabled;
  if ([captureScenario isEqual:@"client-missing"] && !strcmp(symbol, "_AXSetRequestingClient")) return NULL;
  if (!strcmp(symbol, "AXUIElementCopyElementAtPositionWithParams"))
    return [captureScenario isEqual:@"hit-touch-unavailable"] ? NULL : (void *)copyAtPoint;
  if (!strcmp(symbol, "_AXUIElementCreateAppElementWithPid")) return (void *)createApplication;
  if (!strcmp(symbol, "AXUIElementCopyParameterizedAttributeValue")) return (void *)copyAttribute;
  if (!strcmp(symbol, "_AXSetRequestingClient")) return (void *)setRequestingClient;
  if (!strcmp(symbol, "AXAttributeForXCAttribute")) return (void *)attributeNumber;
  if (!strcmp(symbol, "AXValueGetType")) return (void *)valueType;
  if (!strcmp(symbol, "AXValueGetValue")) return (void *)valueGet;
  return NULL;
}

NSDictionary *failureResponse(NSString *requestId, NSString *kind, NSString *code, NSString *message)
{
  return @{ @"requestId": requestId, @"error_kind": kind, @"error_code": code, @"error": message };
}

static void require(BOOL condition, NSString *message)
{
  if (condition) return;
  fprintf(stderr, "%s\n", message.UTF8String);
  exit(1);
}

int main(int argc, const char *argv[])
{
  @autoreleasepool {
    require(argc == 2, @"one capture scenario is required");
    NSString *scenario = @(argv[1]);
    if ([scenario hasPrefix:@"client-"]) {
      captureScenario = scenario;
      accessibilityEnabled = [scenario isEqual:@"client-enabled"];
      NSString *setupError = nil;
      BridgeRuntime *client = [[FixtureRuntime alloc] initWithError:&setupError];
      if ([scenario hasSuffix:@"missing"]) {
        require(!client && setupError.length && !enableCalls, @"missing AX bindings must refuse before changing accessibility");
      } else {
        require(client && accessibilityEnabled, @"the live AX server must be enabled");
        require(enableCalls == ([scenario isEqual:@"client-enabled"] ? 0 : 1), @"enable only an inactive AX server");
      }
      return 0;
    }
    if ([scenario hasPrefix:@"panels-"]) {
      // The displays an unfolded iPhone Duo Simulator lists; the TV output is not a built-in panel.
      fixtureDisplays = @[ fixtureDisplay(1, 0, CGSizeMake(1398, 2034), 0), fixtureDisplay(2, 1, CGSizeZero, 0),
                           fixtureDisplay(3, 0, CGSizeMake(2007, 2853), 2) ];
      NSArray<NSString *> *parts = [scenario componentsSeparatedByString:@":"];
      if ([parts[0] isEqual:@"panels-no-class"]) unavailableClass = parts[1];
      if ([parts[0] isEqual:@"panels-no-selector"]) classWithoutSelectors = parts[1];
      if ([scenario isEqual:@"panels-unlisted"]) fixtureDisplays = nil;
      if ([scenario isEqual:@"panels-none"]) fixtureDisplays = @[];
      if ([scenario isEqual:@"panels-none-built-in"]) fixtureDisplays = @[ fixtureDisplays[1] ];
      if ([scenario isEqual:@"panels-unknown-power"]) fixtureDisplays[0].backlightState = 9;
      if ([scenario isEqual:@"panels-no-size"]) fixtureDisplays[2].nativeSize = CGSizeZero;
      if ([scenario isEqual:@"panels-no-identity"]) fixtureDisplays[2].displayId = 0;
      BOOL oriented = [parts[0] isEqual:@"panels-orientation"];
      if (oriented) fixtureDisplays[2].shownOrientation = [parts[1] isEqual:@"none"] ? nil : [parts[1] isEqual:@"number"] ? @90 : parts[1];
      if ([scenario isEqual:@"panels-stale-orientation"]) {
        // A cached turn proves nothing about the screen now.
        oriented = displayCannotUpdate = YES;
        fixtureDisplays[2].currentOrientation = @"rot90";
      }
      BOOL turned = [@[@"rot90", @"rot270"] containsObject:parts.lastObject];
      NSArray<SnapshotBridgePanel *> *panels = [[BridgeRuntime alloc] builtInPanels];
      if (!oriented && ![scenario isEqual:@"panels-measured"]) {
        require(panels == nil, @"an unmeasured panel must read as nil, never as a shorter list");
        return 0;
      }
      require(panels.count == 2 && panels[0].displayId == 1 && panels[0].primary && !panels[0].lit &&
              panels[1].displayId == 3 && !panels[1].primary && panels[1].lit && displayUpdates == 0 &&
              CGSizeEqualToSize(panels[1].points, CGSizeMake(669, 951)), @"both panels must be measured, without a display update");
      require([[BridgeRuntime alloc] contentIsTurnedOnPanel:panels[1]] == turned, @"only a fresh quarter turn is a turn");
      require(displayUpdates == (displayCannotUpdate ? 0 : 1), @"one orientation read updates one display");
      return 0;
    }
    if ([scenario isEqual:@"identity"] || [scenario isEqual:@"request-budget"] || [scenario hasPrefix:@"api-depth-"]) {
      BOOL budget = [scenario isEqual:@"request-budget"];
      NSUInteger depth = [scenario hasPrefix:@"api-depth-"] ? [[scenario substringFromIndex:10] integerValue] : kMaximumRequestLevels - 1;
      NSMutableArray *children = [NSMutableArray array];
      for (NSUInteger i = 0; i < (budget ? 80 : 2); i++) {
        [children addObject:@{@"UIAccessibilitySnapshotKeyAttributes": @{}, @"UIAccessibilitySnapshotKeyChildren": @[],
            @"UIAccessibilitySnapshotKeyElement": @(i), @"UIAccessibilitySnapshotKeyChildrenCount": @(budget ? 1 : 0)}];
      }
      NSDictionary *root = @{@"UIAccessibilitySnapshotKeyAttributes": @{}, @"UIAccessibilitySnapshotKeyChildren": children};
      __block NSUInteger requests = 0;
      BOOL truncated = NO;
      NSError *failure = nil;
      NSDictionary *result = captureSnapshotTree(@"root", depth, 1000, 0, ^id(id element, NSUInteger levels, NSUInteger nodes, NSError **error) {
        requests++;
        if ([scenario hasPrefix:@"api-depth-"]) {
          NSUInteger start = [element isKindOfClass:NSNumber.class] ? [element unsignedIntegerValue] : 0;
          require(levels == MIN(depth + 1 - start, kMaximumRequestLevels), [NSString stringWithFormat:@"native levels must include the root exactly once, at most %lu per request", (unsigned long)kMaximumRequestLevels]);
          NSUInteger end = MIN(start + levels, depth + 1);
          NSDictionary *tree = nil;
          for (NSUInteger level = end; level-- > start;) tree = @{@"UIAccessibilitySnapshotKeyAttributes": @{}, @"UIAccessibilitySnapshotKeyElement": @(level), @"UIAccessibilitySnapshotKeyChildrenCount": [scenario isEqual:@"api-depth-unknown"] ? [NSNull null] : @(level < depth ? 1 : 0), @"UIAccessibilitySnapshotKeyChildren": tree ? @[tree] : @[]};
          return tree;
        }
        if ([element isEqual:@"root"]) return root;
        return @{@"UIAccessibilitySnapshotKeyAttributes": @{}, @"UIAccessibilitySnapshotKeyChildren": @[@{@"UIAccessibilitySnapshotKeyAttributes": @{}, @"UIAccessibilitySnapshotKeyChildren": @[]}]};
      }, &truncated, NULL, &failure);
      if (budget) require(!result && failure.code == 1 && requests == kMaximumRequestsPerCapture, @"request budget must fail without publishing partial content");
      else if ([scenario isEqual:@"identity"]) require(result == root && requests == 1, @"healthy capture must reuse the native tree");
      else {
        NSUInteger count = 0;
        for (NSDictionary *node = result; node; node = [node[@"UIAccessibilitySnapshotKeyChildren"] firstObject]) count++;
        // Each continuation re-reads its root, so one request adds at most kMaximumRequestLevels - 1 edges.
        require(count == depth + 1 && truncated == [scenario isEqual:@"api-depth-unknown"] && requests == MAX(1, (depth + kMaximumRequestLevels - 2) / (kMaximumRequestLevels - 1)), @"every requested depth must include root plus permitted descendants");
      }
      return 0;
    }
    captureScenario = scenario;
    AXElement *target = [AXElement new];
    target.pid = 42;
    AXElement *system = [AXElement new];
    system.pid = 7;

    primaryApplication = target;
    if ([scenario hasPrefix:@"hit-"]) {
      if ([scenario hasPrefix:@"hit-touch-switch"]) {
        switchChild = [AXElement new];
        switchChild.pid = [scenario isEqual:@"hit-touch-switch-foreign"] ? 7 : 42;
      }
      target.frame = system.frame = CGRectMake(0, 0, 400, 800);
      systemApplicationElement = system;
      fixtureWindowFrame = target.frame;
      FixtureDisplay *display = fixtureDisplay(1, 0, CGSizeMake(1200, 2400), 1);
      fixtureDisplays = @[display];
      if ([scenario isEqual:@"hit-panels"]) fixtureDisplays = @[display, fixtureDisplay(2, 0, display.nativeSize, 0)];
      if ([scenario isEqual:@"hit-unknown"]) display.shownOrientation = nil;
      if ([scenario hasPrefix:@"hit-rot"]) display.shownOrientation = [scenario substringFromIndex:4];
      NSString *setupError = nil;
      BridgeRuntime *client = [[FixtureRuntime alloc] initWithError:&setupError];
      require(client != nil, setupError);
      NSDictionary *reply = [client hitTestForProcess:42 point:CGPointZero maxDurationMs:1000 requestId:@"point"];
      NSString *refusal = @{
        @"hit-foreign": @"hit-foreign-process",
        @"hit-panels": @"hit-display-ambiguous",
        @"hit-unknown": @"window-coordinate-space-unresolved",
        @"hit-lost": @"foreground-owner-changed",
        @"hit-turn": @"hit-display-changed",
        @"hit-no-ref": @"hit-element-unreadable",
        @"hit-empty": @"hit-element-unreadable"
      }[scenario];
      if (refusal) require([reply[@"error_code"] isEqual:refusal], reply.description);
      else if ([scenario isEqual:@"hit-none"]) require([reply[@"ok"] isEqual:@YES] && reply[@"hit"] == NSNull.null, reply.description);
      else {
        NSDictionary *hit = reply[@"hit"];
        require([reply[@"ok"] isEqual:@YES] && [hit isKindOfClass:NSDictionary.class], reply.description);
        require([hit[@"node"][@"XC_kAXXCAttributeElementType"] isEqual:switchChild ? @"SwiftUI.AccessibilityNode" : @"UIButton"] &&
                hit[@"node"][@"XC_kAXXCAttributeFrame"] != nil, reply.description);
        if ([display.shownOrientation isEqual:@"rot0"]) require(!hit[@"landscape"], reply.description);
        else require([hit[@"landscape"][@"rotation"] isEqual:display.shownOrientation], reply.description);
        NSString *match = hit[@"touchMatch"];
        if ([scenario isEqual:@"hit-touch-switch"]) require([match isEqual:@"inner-switch"], reply.description);
        else if (![scenario hasPrefix:@"hit-touch-"] || [scenario isEqual:@"hit-touch-direct"])
          require([match isEqual:@"element"], reply.description);
        else require(!match, reply.description);
        if ([scenario isEqual:@"hit-rot90"]) require(probed.x == 0 && probed.y > 799 && probed.y < 800, reply.description);
        if ([scenario isEqual:@"hit-rot270"]) require(probed.y == 0 && probed.x > 399 && probed.x < 400, reply.description);
      }
      return 0;
    }
    NSString *expectedCode = nil;
    NSUInteger expectedCaptures = 0;
    if ([scenario isEqual:@"runtime-budget"]) {
      expectedCaptures = kMaximumRequestsPerCapture;
      expectedCode = @"continuation-budget-exhausted";
    } else if ([scenario isEqual:@"wide-proof-windowed-continuation"]) {
      // Full screen before the read and after it, windowed at the continuation's own check.
      system.frame = CGRectMake(0, 0, 820, 1180);
      systemApplicationElement = system;
      windowedAtRead = 2;
      expectedCode = @"app-window-geometry-unproven";
      expectedCaptures = 1;
    } else if ([scenario hasPrefix:@"duo-folded-"] || [scenario hasPrefix:@"duo-proof-unfolds"] ||
               [scenario isEqual:@"wide-duo-folded-continuation"]) {
      // Each proof reads the primary app once: before the read, before a continuation, after the
      // acquisition, and after the last native read. Only the named one sees the other panel.
      systemApplicationElement = system;
      fixtureWindowFrame = CGRectMake(0, 0, 669, 951);
      foldedAtRead = [scenario isEqual:@"duo-proof-unfolds-during-read"] ? 1 :
          [scenario isEqual:@"duo-folded-at-final-proof"] ? 3 : 2;
      expectedCode = @"app-window-geometry-unproven";
      expectedCaptures = [scenario isEqual:@"duo-folded-at-final-proof"] ? 2 : 1;
    } else if ([scenario hasPrefix:@"wide-"] || [scenario isEqual:@"zero-depth"]) {
      expectedCaptures = [scenario isEqual:@"wide-continuation"] ? 2 : 1;
    } else if ([scenario hasPrefix:@"depth-"]) {
      expectedCaptures = [scenario isEqual:@"depth-bound"] ? 5 : [scenario isEqual:@"depth-nodes"] ? 2 : 3;
      if ([@[@"depth-missing-element", @"depth-null-element", @"depth-incomplete", @"depth-malformed-continuation", @"depth-missing-count", @"depth-invalid-count", @"depth-continuation-count", @"depth-fractional-count", @"depth-nan-count", @"depth-negative-count"] containsObject:scenario]) {
        expectedCode = @"snapshot-tree-malformed";
        if (![scenario isEqual:@"depth-incomplete"] && ![scenario isEqual:@"depth-malformed-continuation"] && ![scenario isEqual:@"depth-continuation-count"]) expectedCaptures = 2;
        // The continuation found fewer children than the first read counted: the tree changed.
        if ([scenario isEqual:@"depth-incomplete"]) expectedCode = @"snapshot-tree-changed";
      }
      if ([scenario isEqual:@"depth-timeout"]) {
        expectedCode = @"application-timeout";
        expectedCaptures = 1;
      }
      if ([scenario isEqual:@"depth-owner-change"]) {
        replacementApplication = system;
        expectedCode = @"foreground-owner-changed";
      }
    } else if ([scenario isEqual:@"unavailable"] || [scenario isEqual:@"rejected"]) {
      expectedCaptures = [scenario isEqual:@"rejected"] ? 3 : 1;
      expectedCode = @"application-server-unavailable";
    } else if ([scenario hasPrefix:@"keyboard-"]) {
      // Only a complete tree with a keyboard and no focused node costs the responder read.
      BOOL duo = [scenario isEqual:@"keyboard-hidden-input-duo"];
      BOOL refused = duo || [scenario isEqual:@"keyboard-hidden-input"];
      systemApplicationElement = system;
      system.frame = target.frame = CGRectMake(0, 0, 820, 1180);
      if (duo) {
        fixtureWindowFrame = CGRectMake(0, 0, 669, 951);
        showFoldedDevice(NO);
      }
      expectedCode = refused ? @"keyboard-focus-outside-tree" : nil;
      expectedCaptures = refused || [scenario isEqual:@"keyboard-no-responder"] ? 2 : 1;
    } else if ([scenario isEqualToString:@"stable"] || [scenario hasPrefix:@"siblings-"]) {
      expectedCaptures = 1;
    } else if ([scenario isEqualToString:@"full-screen"] || [scenario isEqualToString:@"windowed"]) {
      // Frames an iPad Air 11-inch simulator reports for a full-screen app and for a windowed one.
      system.frame = CGRectMake(0, 0, 820, 1180);
      systemApplicationElement = system;
      BOOL windowed = [scenario isEqualToString:@"windowed"];
      target.frame = windowed ? CGRectMake(223, 290, 375, 486) : system.frame;
      expectedCode = windowed ? @"app-window-not-full-screen" : nil;
      expectedCaptures = windowed ? 0 : 1;
    } else if ([scenario hasPrefix:@"duo-"]) {
      // Unfolded: the system app keeps the outer panel's box while the app fills the inner panel.
      BOOL opening = [scenario isEqual:@"duo-opening"];
      system.frame = opening ? CGRectMake(0, 0, 466, 678) : CGRectMake(0, 0, 155.333, 226);
      target.frame = CGRectMake(0, 0, 223, 317);
      if ([scenario isEqual:@"duo-split"]) target.frame = CGRectMake(0, 0, 223, 158);
      if ([scenario isEqual:@"duo-offset"]) target.frame = CGRectMake(20, 0, 223, 317);
      if ([scenario isEqual:@"duo-unscaled"]) system.frame = CGRectMake(0, 0, 155.333, 317);
      systemApplicationElement = system;
      fixturePanels = @[ fixturePanel(CGSizeMake(466, 678), YES, opening),
                         fixturePanel(CGSizeMake(669, 951), NO, ![scenario isEqual:@"duo-dark"]) ];
      if ([scenario isEqual:@"duo-one-panel"]) fixturePanels = @[ fixturePanel(CGSizeMake(466, 678), YES, YES) ];
      if ([scenario isEqual:@"duo-unmeasured"]) fixturePanels = nil;
      foldsDuringRead = [scenario isEqual:@"duo-folds-during-read"];
      turnsDuringRead = [scenario hasPrefix:@"duo-turn"] && [scenario hasSuffix:@"-during-read"];
      // AXRuntime reports the full panel for a Split View pane too; only the pane's own window is narrow.
      BOOL pane = [scenario hasSuffix:@"split-pane"];
      BOOL landscape = pane || [scenario containsString:@"landscape"];
      fixtureWindowFrame = pane ? CGRectMake(0, 0, 469, 669) : landscape ? CGRectMake(0, 0, 951, 669) : CGRectMake(0, 0, 669, 951);
      BOOL served = [@[@"duo-unfolded", @"duo-proof-unfolded", @"duo-turned-landscape"] containsObject:scenario];
      BOOL unspanned = landscape || [scenario isEqual:@"duo-turned-upright-window"];
      expectedCode = served ? nil : foldsDuringRead || turnsDuringRead ? @"app-window-geometry-unproven" : unspanned ? @"window-coordinate-space-unresolved" : @"app-window-not-full-screen";
      expectedCaptures = served || unspanned || foldsDuringRead || turnsDuringRead ? 1 : 0;
    } else if ([scenario hasPrefix:@"owner-lost-"]) {
      replacementApplication = system;
      expectedCode = @"foreground-owner-changed";
      expectedCaptures = 1;
    } else if ([scenario isEqual:@"proof-dimming"]) {
      system.frame = CGRectMake(0, 0, 820, 1180);
      target.frame = system.frame;
      systemApplicationElement = system;
      expectedCode = @"app-window-geometry-unproven";
      expectedCaptures = 2;
    } else if ([scenario hasPrefix:@"proof-"]) {
      // A proof-required read needs a window measured to fill the screen before and after the read.
      system.frame = CGRectMake(0, 0, 820, 1180);
      target.frame = system.frame;
      BOOL unmeasured = [scenario isEqualToString:@"proof-unmeasured"];
      BOOL lostAfterRead = [scenario isEqualToString:@"proof-geometry-lost"];
      systemApplicationElement = unmeasured ? nil : system;
      systemFrameLostAfterReads = lostAfterRead ? 1 : 0;
      expectedCode = (unmeasured || lostAfterRead) ? @"app-window-geometry-unproven" : nil;
      expectedCaptures = unmeasured ? 0 : 1;
    } else if ([scenario isEqualToString:@"changed"]) {
      replacementApplication = system;
      expectedCode = @"foreground-owner-changed";
      expectedCaptures = 1;
    } else {
      require([@[@"covered", @"missing", @"zero-pid", @"malformed"] containsObject:scenario], @"unknown scenario");
      primaryApplication = [scenario isEqualToString:@"covered"] ? system :
          [scenario isEqualToString:@"missing"] ? nil : @"invalid";
      if ([scenario isEqual:@"zero-pid"]) primaryApplication = [AXElement new];
      expectedCode = [scenario isEqual:@"missing"] || [scenario isEqual:@"zero-pid"]
          ? @"foreground-owner-unavailable" : @"foreground-owner-unverified";
    }

    NSString *setupError = nil;
    BridgeRuntime *runtime = [[FixtureRuntime alloc] initWithError:&setupError];
    require(runtime != nil, setupError ?: @"fixture initialization failed");
    NSDictionary *error = nil;
    BOOL exactFit = [scenario isEqual:@"wide-exact"];
    NSUInteger maxNodes = [scenario isEqual:@"runtime-budget"] ? 1000 : 10;
    if ([scenario hasPrefix:@"wide-"] || [scenario isEqual:@"depth-nodes"]) maxNodes = exactFit ? 11 : 3;
    if ([scenario isEqual:@"keyboard-cut-tree"]) maxNodes = 2;
    SnapshotBridgeRead read = {
      .maxDepth = [scenario isEqual:@"zero-depth"] ? 0 : [scenario isEqual:@"depth-bound"] ? 4 : 8,
      .maxNodes = maxNodes,
      .nativeLevelsHint = 0,
      .maxDurationMs = 4000,
      .requireFullScreenWindow = [scenario containsString:@"proof"],
    };
    NSDictionary *result = [runtime snapshotForProcess:42 read:read requestId:@"capture-1" generation:@"generation-1" error:&error];
    if (expectedCode) {
      require(result == nil, @"refused capture must not publish the app tree");
      require([error[@"error_kind"] isEqual:([expectedCode isEqual:@"application-timeout"] ? @"application_not_responding" : [expectedCode isEqual:@"application-server-unavailable"] ? @"application_unavailable" : ([expectedCode isEqual:@"snapshot-tree-malformed"] || [expectedCode isEqual:@"snapshot-tree-changed"]) ? @"malformed_tree" : [expectedCode isEqual:@"continuation-budget-exhausted"] ? @"reader_unavailable" : @"unsupported")], @"refusal must preserve the typed failure kind");
      require([error[@"error_code"] isEqual:expectedCode], @"refusal must name the ownership phase");
      require([error[@"requestId"] isEqual:@"capture-1"], @"refusal must preserve request identity");
    } else {
      require(error == nil && [result[@"ok"] boolValue], @"stable foreground must publish successfully");
      if ([scenario hasPrefix:@"wide-"] || [scenario isEqual:@"zero-depth"]) {
        require([result[@"truncated"] isEqual:@(!exactFit)], @"only omitted content makes the tree truncated");
        NSArray *children = result[@"tree"][@"XC_kAXXCAttributeChildren"];
        require(children.count == (read.maxDepth ? read.maxNodes - 1 : 0), @"bounded capture must retain the permitted children");
        for (NSUInteger i = 0; i < children.count; i++) {
          require([children[i][@"XC_kAXXCAttributeLabel"] isEqual:@(i).stringValue], @"bounded capture must preserve sibling order");
        }
      } else if ([scenario isEqual:@"depth-bound"] || [scenario isEqual:@"depth-nodes"]) {
        require([result[@"truncated"] boolValue], @"bounded capture must disclose omitted content");
        NSDictionary *node = result[@"tree"];
        NSUInteger count = 1;
        while ([node[@"XC_kAXXCAttributeChildren"] count]) {node = [node[@"XC_kAXXCAttributeChildren"] firstObject]; count++;}
        require(count == ([scenario isEqual:@"depth-bound"] ? 5 : 3), @"bounded capture must retain every allowed node");
      } else if ([scenario hasPrefix:@"depth-"]) {
        NSDictionary *node = result[@"tree"];
        for (NSUInteger i = 0; i < 6; i++) node = [node[@"XC_kAXXCAttributeChildren"] firstObject];
        require([node[@"XC_kAXXCAttributeLabel"] isEqual:@"6"], @"recovery must retain the deepest content");
        require(![result[@"truncated"] boolValue], @"complete recovered tree must remain complete");
      } else if ([scenario hasPrefix:@"siblings-"]) {
        NSArray *children = result[@"tree"][@"XC_kAXXCAttributeChildren"];
        NSArray *labels = [children valueForKey:@"XC_kAXXCAttributeLabel"];
        NSDictionary *expected = @{
          @"siblings-same-element": @[@"Dictate", @"Search"],
          @"siblings-changed-content": @[@"Dictate", @"Search", @"Stop"],
          @"siblings-changed-and-back": @[@"Dictate", @"Stop", @"Dictate"],
          @"siblings-two-parents": @[@"left", @"right"],
        };
        require([labels isEqual:expected[scenario] ?: @[@"Dictate", @"Search", @"Dictate"]], @"only one element listed twice under one parent is published once");
        if ([scenario isEqual:@"siblings-changed-descendants"]) {
          NSArray *nested = [children valueForKeyPath:@"XC_kAXXCAttributeChildren.XC_kAXXCAttributeLabel"];
          require([nested isEqual:@[@[@"idle"], @[], @[@"listening"]]], @"siblings whose descendants differ both keep their descendants");
        }
        if ([scenario isEqual:@"siblings-two-parents"]) {
          for (NSDictionary *parent in children) require([parent[@"XC_kAXXCAttributeChildren"] count] == 1, @"each parent keeps its own child");
        }
      } else require([result[@"tree"][@"XC_kAXXCAttributeLabel"] isEqual:@"fixture app"], @"stable capture must publish the materialized app tree");
    }
    if ([scenario isEqual:@"keyboard-cut-tree"]) {
      require([result[@"truncated"] boolValue] && [result[@"tree"][@"XC_kAXXCAttributeChildren"] count] == 1, @"the cut tree must keep its keyboard");
    }
    require(captureCount == expectedCaptures, @"covered apps must be refused before native acquisition");
    if ([scenario isEqual:@"wide-tree-children"]) {
      require([requestedAttributes containsObject:@2], @"the native read must request labels");
      require(![requestedAttributes containsObject:@(childrenAttributeNumber)], @"the native tree already supplies children without a second list of references");
    }
    // One read answers ownership and window placement before acquisition, the first request needs no
    // read of its own, each later request reads once, and so does the check after acquisition.
    if (expectedCode && [expectedCode isEqual:@"app-window-not-full-screen"]) require(orientationReads == 0, @"a window that fills no secondary panel must not cost an orientation read");
    if ([scenario isEqual:@"duo-turned-landscape"]) {
      CGRect root = CGRectNull;
      CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)result[@"tree"][@"XC_kAXXCAttributeFrame"], &root);
      require(CGRectEqualToRect(root, CGRectMake(0, 0, 951, 669)), @"a turned root must take the box of its first window");
    }
    if ([scenario isEqual:@"full-screen"]) require(panelReads == 0, @"an app that fills the system app's screen must not cost a panel read");
    if ([scenario isEqual:@"stable"]) require(primaryAppReads == 2, @"a one-request capture reads the primary app twice");
    if ([scenario isEqual:@"wide-continuation"]) require(primaryAppReads == 3, @"a continuation reads the primary app once more");
  }
  return 0;
}
