// The fixture host for the runner's unit-test build. Compiled only under
// AGENT_DEVICE_RUNNER_UNIT_TESTS (the -D flag AGENT_DEVICE_XCUITEST_INCLUDE_UNIT_TESTS
// adds) and dropped from the npm package by scripts/package-apple-runner-source.mjs,
// so the host app a user builds carries no `--agent-device-*` fixture screen. The
// UnitTests/ suites reach this class through the host's
// +agentDeviceRootViewControllerClass lookup in AgentDeviceRunnerApp.m; a rename here
// must update that lookup.
#import <TargetConditionals.h>

#if TARGET_OS_IOS && defined(AGENT_DEVICE_RUNNER_UNIT_TESTS)
#import "AgentDeviceRunnerApp.h"
#import <UIKit/UIKit.h>
#import <UserNotifications/UserNotifications.h>
#import <WebKit/WebKit.h>
#import "UnitTests/AgentDeviceTextEntryFields.h"

// Mirrors the App Tracking Transparency prompt's real button order: the affirmative button is
// last (#3627). The answer label records which button the app actually took, so a test asserts
// the app's answer instead of the command's own report. `--agent-device-alert-affirmative-only`
// shows the same alert with no decline button at all.
static UIAlertController *RunnerAlertDeclineChoiceFixture(BOOL affirmativeOnly, UILabel *answer) {
  UIAlertController *alert = [UIAlertController
    alertControllerWithTitle:@"“Runner” Would Like to Track Your Activity"
                     message:@"Track your activity across other companies' apps and websites."
              preferredStyle:UIAlertControllerStyleAlert];
  NSArray<NSArray *> *buttons = affirmativeOnly
      ? @[ @[@"Allow", @"Authorized"], @[@"OK", @"Authorized"] ]
      : @[ @[@"Ask App Not to Track", @"Declined"], @[@"Allow", @"Authorized"] ];
  for (NSArray *button in buttons) {
    [alert addAction:[UIAlertAction actionWithTitle:button[0]
                                              style:UIAlertActionStyleDefault
                                            handler:^(UIAlertAction *action) {
                                              (void)action;
                                              answer.text = button[1];
                                            }]];
  }
  return alert;
}

static UIAlertController *RunnerAlertPopupDialogFixture(UIView *anchor, UILabel *answer) {
  UIAlertController *dialog = [UIAlertController alertControllerWithTitle:@"Delete this draft?"
                                                                  message:nil
                                                           preferredStyle:UIAlertControllerStyleActionSheet];
  [dialog addAction:[UIAlertAction actionWithTitle:@"Delete"
                                             style:UIAlertActionStyleDestructive
                                           handler:^(UIAlertAction *action) {
                                             (void)action;
                                             answer.text = @"Deleted";
                                           }]];
  [dialog addAction:[UIAlertAction actionWithTitle:@"Cancel"
                                             style:UIAlertActionStyleCancel
                                           handler:^(UIAlertAction *action) {
                                             (void)action;
                                             answer.text = @"Cancelled";
                                           }]];
  dialog.popoverPresentationController.sourceView = anchor;
  return dialog;
}

static UIViewController *RunnerAlertViewFixture(NSString *title, NSArray<NSString *> *buttons, UILabel *answer) {
  UIViewController *controller = [UIViewController new];
  UILabel *titleLabel = [UILabel new];
  titleLabel.text = title;
  UIStackView *stack = [[UIStackView alloc] initWithArrangedSubviews:@[ titleLabel ]];
  stack.axis = UILayoutConstraintAxisVertical;
  stack.frame = CGRectMake(40, 40, 240, 132);
  stack.distribution = UIStackViewDistributionFillEqually;
  __weak UIViewController *weakController = controller;
  for (NSString *name in buttons) {
    UIAction *action = [UIAction actionWithTitle:name image:nil identifier:nil handler:^(UIAction *sender) {
      answer.text = sender.title;
      [weakController dismissViewControllerAnimated:NO completion:nil];
    }];
    [stack addArrangedSubview:[UIButton buttonWithType:UIButtonTypeSystem primaryAction:action]];
  }
  controller.view.backgroundColor = UIColor.systemBackgroundColor;
  [controller.view addSubview:stack];
  return controller;
}

// UIKit puts a dismiss region over a half-height sheet and another over the screen behind it.
static UIViewController *RunnerAlertHalfSheetFixture(UILabel *answer) {
  UIViewController *sheet = RunnerAlertViewFixture(@"Delete this draft?", @[ @"Delete", @"Cancel" ], answer);
  sheet.sheetPresentationController.detents = @[ UISheetPresentationControllerDetent.mediumDetent ];
  return sheet;
}

// Each row has a button with the label that a popup over the table can also have.
@interface AgentDeviceLongTableFixture : UITableViewController
@property(nonatomic, strong) UILabel *answer;
@end

@implementation AgentDeviceLongTableFixture
+ (NSInteger)rowCount {
  return [NSUserDefaults.standardUserDefaults integerForKey:@"agent-device-long-table"];
}
- (NSInteger)tableView:(UITableView *)tableView numberOfRowsInSection:(NSInteger)section {
  return AgentDeviceLongTableFixture.rowCount;
}
- (UITableViewCell *)tableView:(UITableView *)tableView cellForRowAtIndexPath:(NSIndexPath *)indexPath {
  UITableViewCell *cell = [tableView dequeueReusableCellWithIdentifier:@"row"]
      ?: [[UITableViewCell alloc] initWithStyle:UITableViewCellStyleDefault reuseIdentifier:@"row"];
  cell.textLabel.text = [NSString stringWithFormat:@"Table row %ld", (long)indexPath.row];
  UILabel *answer = self.answer;
  UIAction *cancel = [UIAction actionWithTitle:@"Cancel" image:nil identifier:nil handler:^(UIAction *sender) {
    (void)sender;
    answer.text = @"Row cancelled";
  }];
  UIButton *button = [UIButton buttonWithType:UIButtonTypeSystem primaryAction:cancel];
  [button sizeToFit];
  cell.accessoryView = button;
  return cell;
}
@end

@interface AgentDeviceRunnerFixtureViewController : AgentDeviceRunnerViewController
@end

// A real navigation stack for `back`. `--agent-device-back-navigation-bar` pushes a detail screen,
// so the bar shows UIKit's system back button; the interactive pop is off, so only that button can
// pop it. `--blocked-back` keeps that button but replaces its action, so pressing it navigates
// nowhere. `--shifting-back` makes that press move the bar down instead, so the back button moves
// without any navigation, and `--retitling-back` makes it change the title once instead. `--ticking-title` counts the detail screen's title down every 0.2 s, as a timer does (`--fast-ticking-title`: every 0.02 s),
// so its bar changes without any navigation. `--custom-back-item` instead puts a bar button titled
// "Back" on the root, which is not the system back button and must never be pressed.
// `--floating-back` hides the bar's back button and floats an unlabeled one in the screen's content
// beside the bar, as the iPhone Duo does; `--persistent-floating-back` floats it over the whole stack
// instead, so it stays after the pop, as on the closed Duo; `--hidden-bar` also hides the bar, so that
// button is not a navigation bar's. `--content-back-button` adds an in-content button identified `BackButton` at the
// bottom of the detail screen, which is not the system back button; `--moving-content-back` also moves
// it every 0.05 s; `--top-content-back` puts it just below the bar instead. The root's label reports
// what happened. `--alert-back` makes the back press present an alert over the screen instead of popping.
// `--same-back-title` sets `backButtonDisplayMode = .minimal` on the root and the detail screen and
// pushes a third screen. On iOS 27 every such back button reads "Back", so a pop between the two
// pushed screens keeps the back button's label and only the bar title changes.
@interface AgentDeviceBackNavigationFixture : UINavigationController <UINavigationControllerDelegate>
@property(nonatomic, strong) UILabel *status;
@property(nonatomic, strong) NSTimer *titleTimer;
@property(nonatomic, strong) NSTimer *contentTimer;
@end

@implementation AgentDeviceBackNavigationFixture
- (instancetype)initWithCustomBackItem:(BOOL)customBackItem blockedBack:(BOOL)blockedBack {
  UIViewController *root = [UIViewController new];
  root.title = @"Root";
  root.view.backgroundColor = UIColor.systemBackgroundColor;
  self = [super initWithRootViewController:root];
  if (!self) return nil;
  UILabel *status = [UILabel new];
  status.text = @"Navigation root";
  status.accessibilityIdentifier = @"agent-device-back-navigation-status";
  status.translatesAutoresizingMaskIntoConstraints = NO;
  [root.view addSubview:status];
  [NSLayoutConstraint activateConstraints:@[
    [status.centerXAnchor constraintEqualToAnchor:root.view.centerXAnchor],
    [status.centerYAnchor constraintEqualToAnchor:root.view.centerYAnchor],
  ]];
  self.status = status;
  self.modalPresentationStyle = UIModalPresentationFullScreen;
  if (customBackItem) {
    root.navigationItem.leftBarButtonItem =
        [[UIBarButtonItem alloc] initWithTitle:@"Back" style:UIBarButtonItemStylePlain target:self
                                        action:@selector(customBackPressed)];
  } else {
    UIViewController *detail = [UIViewController new];
    detail.title = @"Detail";
    detail.view.backgroundColor = UIColor.systemTealColor;
    if (blockedBack) {
      if (@available(iOS 16.0, *)) {
        BOOL shifting = [NSProcessInfo.processInfo.arguments containsObject:@"--shifting-back"];
        BOOL retitling = [NSProcessInfo.processInfo.arguments containsObject:@"--retitling-back"];
        __weak UINavigationController *weakSelf = self;
        __weak UIViewController *weakDetail = detail;
        detail.navigationItem.backAction = [UIAction actionWithHandler:^(__kindof UIAction *action) {
          if (shifting) weakSelf.additionalSafeAreaInsets = UIEdgeInsetsMake(30, 0, 0, 0);
          if (retitling) weakDetail.title = @"Unsaved changes";
        }];
      }
    }
    if ([NSProcessInfo.processInfo.arguments containsObject:@"--floating-back"]) {
      detail.navigationItem.hidesBackButton = YES;
      UIButton *floating = [UIButton buttonWithType:UIButtonTypeSystem];
      floating.accessibilityIdentifier = @"BackButton";
      floating.accessibilityLabel = @"";
      [floating setImage:[UIImage systemImageNamed:@"chevron.left"] forState:UIControlStateNormal];
      floating.translatesAutoresizingMaskIntoConstraints = NO;
      __weak UINavigationController *weakSelf = self;
      [floating addAction:[UIAction actionWithHandler:^(__kindof UIAction *action) {
        [weakSelf popViewControllerAnimated:NO];
      }] forControlEvents:UIControlEventTouchUpInside];
      BOOL persistent = [NSProcessInfo.processInfo.arguments containsObject:@"--persistent-floating-back"];
      UIView *host = persistent ? self.view : detail.view;
      [host addSubview:floating];
      [NSLayoutConstraint activateConstraints:@[
        [floating.topAnchor constraintEqualToAnchor:(persistent ? self.navigationBar.bottomAnchor
                                                                : detail.view.safeAreaLayoutGuide.topAnchor)
                                           constant:8],
        [floating.trailingAnchor constraintEqualToAnchor:host.trailingAnchor constant:-16],
        [floating.widthAnchor constraintEqualToConstant:44],
        [floating.heightAnchor constraintEqualToConstant:44],
      ]];
      if ([NSProcessInfo.processInfo.arguments containsObject:@"--hidden-bar"]) {
        [self setNavigationBarHidden:YES animated:NO];
      }
    }
    if ([NSProcessInfo.processInfo.arguments containsObject:@"--alert-back"]) {
      if (@available(iOS 16.0, *)) {
        __weak UIViewController *weakDetail = detail;
        detail.navigationItem.backAction = [UIAction actionWithHandler:^(__kindof UIAction *action) {
          UIAlertController *alert = [UIAlertController alertControllerWithTitle:@"Discard?" message:nil
                                                                  preferredStyle:UIAlertControllerStyleAlert];
          [alert addAction:[UIAlertAction actionWithTitle:@"Stay" style:UIAlertActionStyleCancel handler:nil]];
          [weakDetail presentViewController:alert animated:NO completion:nil];
        }];
      }
    }
    BOOL movingContent = [NSProcessInfo.processInfo.arguments containsObject:@"--moving-content-back"];
    BOOL topContent = [NSProcessInfo.processInfo.arguments containsObject:@"--top-content-back"];
    if (movingContent || topContent || [NSProcessInfo.processInfo.arguments containsObject:@"--content-back-button"]) {
      UIButton *content = [UIButton buttonWithType:UIButtonTypeSystem];
      content.accessibilityIdentifier = @"BackButton";
      [content setTitle:@"Content" forState:UIControlStateNormal];
      content.translatesAutoresizingMaskIntoConstraints = NO;
      [detail.view addSubview:content];
      // The constraint on the edge the button hangs from: the top one under `--top-content-back`, else the bottom.
      CGFloat rest = topContent ? 16 : -16;
      CGFloat moved = topContent ? 60 : -60;
      NSLayoutConstraint *edge = topContent
          ? [content.topAnchor constraintEqualToAnchor:detail.view.safeAreaLayoutGuide.topAnchor constant:rest]
          : [content.bottomAnchor constraintEqualToAnchor:detail.view.safeAreaLayoutGuide.bottomAnchor constant:rest];
      [NSLayoutConstraint activateConstraints:@[
        edge,
        [content.centerXAnchor constraintEqualToAnchor:detail.view.centerXAnchor],
        [content.widthAnchor constraintEqualToConstant:120],
        [content.heightAnchor constraintEqualToConstant:44],
      ]];
      if (movingContent) {
        __block BOOL up = NO;
        __weak UIViewController *weakDetail = detail;
        self.contentTimer = [NSTimer scheduledTimerWithTimeInterval:0.05 repeats:YES block:^(NSTimer *timer) {
          up = !up;
          edge.constant = up ? moved : rest;
          [weakDetail.view layoutIfNeeded];
        }];
      }
    }
    BOOL fastTicking = [NSProcessInfo.processInfo.arguments containsObject:@"--fast-ticking-title"];
    if (fastTicking || [NSProcessInfo.processInfo.arguments containsObject:@"--ticking-title"]) {
      __block NSInteger remaining = 59;
      __weak UIViewController *weakDetail = detail;
      self.titleTimer = [NSTimer scheduledTimerWithTimeInterval:(fastTicking ? 0.02 : 0.2) repeats:YES block:^(NSTimer *timer) {
        remaining = remaining > 0 ? remaining - 1 : 59;
        weakDetail.title = [NSString stringWithFormat:@"0:%02ld", (long)remaining];
      }];
    }
    [self pushViewController:detail animated:NO];
    if ([NSProcessInfo.processInfo.arguments containsObject:@"--same-back-title"]) {
      root.navigationItem.backButtonDisplayMode = UINavigationItemBackButtonDisplayModeMinimal;
      detail.navigationItem.backButtonDisplayMode = UINavigationItemBackButtonDisplayModeMinimal;
      UIViewController *third = [UIViewController new];
      third.title = @"Third";
      third.view.backgroundColor = UIColor.systemIndigoColor;
      [self pushViewController:third animated:NO];
    }
  }
  return self;
}

- (void)viewDidLoad {
  [super viewDidLoad];
  self.interactivePopGestureRecognizer.enabled = NO;
  self.delegate = self;
}

- (void)customBackPressed {
  self.status.text = @"Custom back pressed";
}

- (void)navigationController:(UINavigationController *)navigationController
       didShowViewController:(UIViewController *)viewController
                    animated:(BOOL)animated {
  // Only the pushed stack ever shows its root again, and only by popping the detail screen.
  if (viewController == self.viewControllers.firstObject && viewController.navigationItem.leftBarButtonItem == nil) {
    self.status.text = @"Back pressed";
  }
}
@end

// `--two-stacks` shows two pushed navigation stacks, one above the other, so two hittable system
// back buttons are on screen at once and neither is the one `back` should press.
@interface AgentDeviceTwoStacksBackFixture : UIViewController
@end

@implementation AgentDeviceTwoStacksBackFixture
- (void)viewDidLoad {
  [super viewDidLoad];
  self.view.backgroundColor = UIColor.systemBackgroundColor;
  UIStackView *stack = [UIStackView new];
  stack.axis = UILayoutConstraintAxisVertical;
  stack.distribution = UIStackViewDistributionFillEqually;
  stack.translatesAutoresizingMaskIntoConstraints = NO;
  [self.view addSubview:stack];
  [NSLayoutConstraint activateConstraints:@[
    [stack.topAnchor constraintEqualToAnchor:self.view.safeAreaLayoutGuide.topAnchor],
    [stack.bottomAnchor constraintEqualToAnchor:self.view.bottomAnchor],
    [stack.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor],
    [stack.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor],
  ]];
  for (NSInteger index = 0; index < 2; index++) {
    AgentDeviceBackNavigationFixture *child = [[AgentDeviceBackNavigationFixture alloc] initWithCustomBackItem:NO
                                                                                                  blockedBack:NO];
    [self addChildViewController:child];
    [stack addArrangedSubview:child.view];
    [child didMoveToParentViewController:self];
  }
}
@end

@interface AgentDeviceRunnerFixtureViewController ()
    <UNUserNotificationCenterDelegate, UITextFieldDelegate, UIPickerViewDataSource, UIPickerViewDelegate>
// Held for the app's lifetime: a window nobody retained would be gone before the test queried it.
@property(nonatomic, strong) UIWindow *secondWindow;
@property(nonatomic, strong) UILabel *navigationBackStatus;
@property(nonatomic, strong) NSTimer *animationTimer;
@property(nonatomic, strong) UILabel *maskedToggleStatus;
@property(nonatomic, strong) UILabel *maskedDeliveryStatus;
@property(nonatomic, strong) UILabel *maskedTextLengthStatus;
@property(nonatomic, assign) NSUInteger maskedTogglePresses;
@property(nonatomic, strong) UILabel *alertActionStatus;
@property(nonatomic, strong) UILabel *alertActivationBusyAnswer;
@property(nonatomic, strong) UILabel *alertDeclineAnswer;
@property(nonatomic, assign) NSUInteger firstAlertActions;
@property(nonatomic, assign) NSUInteger replacementAlertActions;
@property(nonatomic, strong) UILabel *textEntryWriteBackStatus;
@property(nonatomic, strong) UILabel *textEntryDigitSlots;
@property(nonatomic, strong) UILabel *textEntrySubmitStatus;
@property(nonatomic, assign) NSUInteger textEntrySubmits;
@property(nonatomic, assign) BOOL textEntryDroppedFinalDigit;
// Counts presses a gesture landed on a control that is not a text input, so a test can tell a
// refusal that ran nothing from one that dispatched its gesture first and refused afterwards.
@property(nonatomic, strong) UILabel *tapWitnessStatus;
@property(nonatomic, assign) NSUInteger tapWitnessPresses;
// Filled from the fixture field's own delegate callbacks so a test can tell that a gesture really
// took focus from an input that has stopped answering the accessibility query that found it.
@property(nonatomic, strong) UILabel *textEntryFocusWitness;
@property(nonatomic, assign) NSUInteger textEntryWriteBacks;
@property(nonatomic, assign) NSUInteger textEntryTotalEdits;
@property(nonatomic, copy, nullable) NSString *textEntryRenderedValue;
@property(nonatomic, assign) NSTimeInterval textEntryLastEditTime;
@property(nonatomic, assign) NSTimeInterval textEntryBurstStartTime;
@property(nonatomic, assign) NSUInteger textEntryBurstEdits;
@property(nonatomic, assign) NSTimeInterval textEntryBurstMinGap;
@property(nonatomic, assign) NSTimeInterval textEntryAcknowledgeWindowSeconds;
@property(nonatomic, strong) NSLayoutConstraint *textEntryFieldTop;
@property(nonatomic, weak) UITextField *textEntryField;
@property(nonatomic, assign) BOOL alertFixtureStarted;
@property(nonatomic, strong) NSTimer *alertActivationBusyBackstop;
@property(nonatomic, strong) NSTimer *alertBannerRepost;
@property(nonatomic, weak) UITextField *keyboardBusyField;
@property(nonatomic, strong) UILabel *keyboardBusyAnswer;
@property(nonatomic, strong) NSTimer *keyboardBusyBackstop;
@property(nonatomic, assign) BOOL popoverLateFocusGranted;
@end

// A one-time-code field that announces how many digits it holds instead of the digits, the way
// React Native OTP inputs set `accessibilityValue` on their hidden text input.
@interface AgentDeviceDigitCountTextField : UITextField
@end

@implementation AgentDeviceDigitCountTextField
- (NSString *)accessibilityValue {
  return [NSString stringWithFormat:@"%lu of 6 digits", (unsigned long)self.text.length];
}
@end

// A field that reformats its own text on every edit into `## ### ## ##` digit groups, the way a
// digit-grouping formatter in a Flutter or React Native input does. The accessibility value is
// what the user sees — the formatted string — so it never equals the digits a `fill` sent (#2634).
// The field owns the delegate it installs, keeping the formatter out of the view controller's
// own delegate callbacks.
@interface AgentDeviceDigitGroupingTextField : UITextField <UITextFieldDelegate>
@end

@interface AgentDeviceCurrencyTextField : UITextField <UITextFieldDelegate>
@property(nonatomic, strong) UILabel *entryStatus;
@property(nonatomic, assign) NSUInteger insertedDigits;
@end

@interface AgentDeviceSubmitClearingTextField : UITextField <UITextFieldDelegate>
@property(nonatomic, strong) UILabel *entryStatus;
@property(nonatomic, assign) NSUInteger submits;
@end

static NSString *AgentDeviceFormatGroupedDigits(NSString *raw) {
  NSMutableString *digits = [NSMutableString string];
  NSCharacterSet *nonDigits = [[NSCharacterSet decimalDigitCharacterSet] invertedSet];
  for (NSString *chunk in [raw componentsSeparatedByCharactersInSet:nonDigits]) {
    [digits appendString:chunk];
  }
  NSMutableArray<NSNumber *> *groupWidths = [NSMutableArray arrayWithArray:@[@2, @3, @2, @2]];
  NSMutableString *formatted = [NSMutableString string];
  NSUInteger cursor = 0;
  for (NSNumber *width in groupWidths) {
    if (cursor >= digits.length) {
      break;
    }
    if (formatted.length > 0) {
      [formatted appendString:@" "];
    }
    NSUInteger end = MIN(cursor + width.unsignedIntegerValue, digits.length);
    [formatted appendString:[digits substringWithRange:NSMakeRange(cursor, end - cursor)]];
    cursor = end;
  }
  // Digits past the last group keep grouping by threes rather than vanishing from the field.
  while (cursor < digits.length) {
    NSUInteger end = MIN(cursor + 3, digits.length);
    [formatted appendString:[NSString stringWithFormat:@" %@", [digits substringWithRange:NSMakeRange(cursor, end - cursor)]]];
    cursor = end;
  }
  return formatted;
}

static NSUInteger AgentDeviceDigitCount(NSString *text, NSUInteger limit) {
  NSUInteger count = 0;
  for (NSUInteger index = 0; index < limit && index < text.length; index++) {
    if ([NSCharacterSet.decimalDigitCharacterSet characterIsMember:[text characterAtIndex:index]]) {
      count += 1;
    }
  }
  return count;
}

@implementation AgentDeviceDigitGroupingTextField
- (BOOL)textField:(UITextField *)textField
      shouldChangeCharactersInRange:(NSRange)range
               replacementString:(NSString *)string {
  NSString *combined = [textField.text stringByReplacingCharactersInRange:range withString:string];
  NSString *formatted = AgentDeviceFormatGroupedDigits(combined);
  textField.text = formatted;
  // Assigning `text` drops the caret at the end, which a real grouping formatter does not do:
  // a mid-string edit must keep editing where the user put the caret. The digits before the
  // caret survive the reformat unchanged, so the caret belongs before the digit that follows
  // them — past the separators the grouping inserted behind them — and at the end when it
  // followed all of them. Typed digits count as before the caret; a delete does not move it.
  NSUInteger digitsBeforeCaret =
      AgentDeviceDigitCount(textField.text, range.location) + AgentDeviceDigitCount(string, string.length);
  NSUInteger caretOffset = formatted.length;
  NSUInteger seen = 0;
  for (NSUInteger index = 0; index < formatted.length; index++) {
    if (![NSCharacterSet.decimalDigitCharacterSet characterIsMember:[formatted characterAtIndex:index]]) {
      continue;
    }
    seen += 1;
    if (seen == digitsBeforeCaret + 1) {
      caretOffset = index;
      break;
    }
  }
  textField.selectedTextRange = [textField textRangeFromPosition:[textField positionFromPosition:textField.beginningOfDocument offset:caretOffset]
                                                      toPosition:[textField positionFromPosition:textField.beginningOfDocument offset:caretOffset]];
  return NO;
}
@end

@implementation AgentDeviceCurrencyTextField
- (BOOL)textField:(UITextField *)textField
      shouldChangeCharactersInRange:(NSRange)range
               replacementString:(NSString *)string {
  NSString *combined = [textField.text stringByReplacingCharactersInRange:range withString:string];
  NSMutableString *digits = [NSMutableString string];
  for (NSString *part in [combined componentsSeparatedByCharactersInSet:NSCharacterSet.decimalDigitCharacterSet.invertedSet]) {
    [digits appendString:part];
  }
  unsigned long long cents = digits.longLongValue;
  textField.text = [NSString stringWithFormat:@"$%llu.%02llu", cents / 100, cents % 100];
  self.insertedDigits += AgentDeviceDigitCount(string, string.length);
  self.entryStatus.text = [NSString stringWithFormat:@"%lu", (unsigned long)self.insertedDigits];
  textField.selectedTextRange = [textField textRangeFromPosition:textField.endOfDocument toPosition:textField.endOfDocument];
  return NO;
}
@end

@implementation AgentDeviceSubmitClearingTextField
- (BOOL)textFieldShouldReturn:(UITextField *)textField {
  self.submits += 1;
  self.entryStatus.text = [NSString stringWithFormat:@"%lu", (unsigned long)self.submits];
  textField.text = @"";
  return YES;
}
@end

@implementation AgentDeviceRunnerFixtureViewController

// The picker-wheel fixture's content: one component, so the screen holds exactly one wheel.
- (NSInteger)numberOfComponentsInPickerView:(UIPickerView *)pickerView {
  return 1;
}

- (NSInteger)pickerView:(UIPickerView *)pickerView numberOfRowsInComponent:(NSInteger)component {
  return 4;
}

- (NSString *)pickerView:(UIPickerView *)pickerView titleForRow:(NSInteger)row forComponent:(NSInteger)component {
  return @[@"First", @"Second", @"Third", @"Fourth"][row];
}

// `--hide-status-bar` stands in for a landscape iPhone, full-screen video, or an RN screen that hides
// its status bar.
- (BOOL)prefersStatusBarHidden {
  return [NSProcessInfo.processInfo.arguments containsObject:@"--hide-status-bar"];
}

// An animation that never ends is what "busy" looks like to XCTest while it decides whether the app
// may receive an event: the app keeps reporting work in flight, which is the state that cost an alert
// command its whole deadline in #2546. It stops the moment an alert button is answered, since that
// answer is the event the runner is trying to land, and the backstop stops it even when no answer
// arrives so a regressed run finishes rather than waiting out XCTest's own timeout. The test passes
// the backstop after `--agent-device-alert-activation-busy`, sized to outlast its whole resolution
// and activation budget, so a slow host cannot end the busy state before the answer lands. A layer
// animation on its own is not enough; only a UIView animation counts as in-flight work here.
static NSTimeInterval AgentDeviceAlertActivationBusyWindow(void) {
  NSArray<NSString *> *arguments = NSProcessInfo.processInfo.arguments;
  NSUInteger flag = [arguments indexOfObject:@"--agent-device-alert-activation-busy"];
  return flag + 1 < arguments.count ? arguments[flag + 1].doubleValue : 0;
}

- (void)startAlertActivationBusy {
  if (self.alertActivationBusyBackstop != nil) {
    return;
  }
  self.alertActivationBusyBackstop = [NSTimer scheduledTimerWithTimeInterval:AgentDeviceAlertActivationBusyWindow()
                                                                      target:self
                                                                    selector:@selector(stopAlertActivationBusy)
                                                                    userInfo:nil
                                                                     repeats:NO];
  [UIView animateWithDuration:0.4
                          delay:0
                        options:(UIViewAnimationOptionRepeat | UIViewAnimationOptionAutoreverse)
                     animations:^{
                       self.alertActionStatus.transform = CGAffineTransformMakeTranslation(0, 8);
                     }
                     completion:nil];
}

- (void)stopAlertActivationBusy {
  [self.alertActionStatus.layer removeAllAnimations];
  self.alertActionStatus.transform = CGAffineTransformIdentity;
  [self.alertActivationBusyBackstop invalidate];
  self.alertActivationBusyBackstop = nil;
}

// Places a keyboard fixture's field below `above`, and the label that answers what its controls did
// below the field.
static void AgentDeviceAddKeyboardFieldWithAnswer(UIView *view, UITextField *field, UILabel *answer, UIView *above) {
  field.translatesAutoresizingMaskIntoConstraints = NO;
  answer.translatesAutoresizingMaskIntoConstraints = NO;
  [view addSubview:field];
  [view addSubview:answer];
  [NSLayoutConstraint activateConstraints:@[
    [field.centerXAnchor constraintEqualToAnchor:view.centerXAnchor],
    [field.topAnchor constraintEqualToAnchor:above.bottomAnchor constant:24],
    [field.widthAnchor constraintEqualToConstant:240],
    [field.heightAnchor constraintEqualToConstant:44],
    [answer.centerXAnchor constraintEqualToAnchor:view.centerXAnchor],
    [answer.topAnchor constraintEqualToAnchor:field.bottomAnchor constant:12],
  ]];
}

// The keyboard counterpart of the busy alert: the field starts the same never-ending UIView animation
// when it takes focus, so XCTest sees work in flight for as long as the keyboard is up. Its Done
// accessory and its return key record whether they landed while the app was still busy. The backstop
// passed after `--agent-device-keyboard-busy` ends the busy state, so a command that waits for the app
// to idle before it taps still finishes, and records "after busy" instead of outlasting the test.
static NSTimeInterval AgentDeviceKeyboardBusyWindow(void) {
  NSArray<NSString *> *arguments = NSProcessInfo.processInfo.arguments;
  NSUInteger flag = [arguments indexOfObject:@"--agent-device-keyboard-busy"];
  return flag + 1 < arguments.count ? arguments[flag + 1].doubleValue : 0;
}

- (void)startKeyboardBusy {
  if (self.keyboardBusyBackstop != nil) {
    return;
  }
  self.keyboardBusyBackstop = [NSTimer scheduledTimerWithTimeInterval:AgentDeviceKeyboardBusyWindow()
                                                               target:self
                                                             selector:@selector(stopKeyboardBusy)
                                                             userInfo:nil
                                                              repeats:NO];
  [UIView animateWithDuration:0.4
                          delay:0
                        options:(UIViewAnimationOptionRepeat | UIViewAnimationOptionAutoreverse)
                     animations:^{
                       self.keyboardBusyAnswer.transform = CGAffineTransformMakeTranslation(0, 8);
                     }
                     completion:nil];
}

- (void)stopKeyboardBusy {
  [self.keyboardBusyAnswer.layer removeAllAnimations];
  self.keyboardBusyAnswer.transform = CGAffineTransformIdentity;
  [self.keyboardBusyBackstop invalidate];
  self.keyboardBusyBackstop = nil;
}

- (void)recordKeyboardBusyAnswer:(NSString *)control {
  self.keyboardBusyAnswer.text = [NSString
      stringWithFormat:@"%@ %@", control, self.keyboardBusyBackstop != nil ? @"while busy" : @"after busy"];
  [self stopKeyboardBusy];
  [self.keyboardBusyField resignFirstResponder];
}

- (void)keyboardBusyDonePressed {
  [self recordKeyboardBusyAnswer:@"Done"];
}

- (void)keyboardBusyReturnPressed {
  [self recordKeyboardBusyAnswer:@"Return"];
}

// A banner from this app, shown over its own alert and re-posted before the previous one expires so
// one is on screen for as long as the first alert is unanswered. XCTest treats such a banner as an
// interruption of every event aimed at the app (#2546's late tap, from the banner side).
- (void)startAlertBannerThen:(dispatch_block_t)presentAlert {
  UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
  center.delegate = self;
  [center requestAuthorizationWithOptions:UNAuthorizationOptionAlert
                        completionHandler:^(BOOL granted, NSError *error) {
                          (void)error;
                          if (!granted) {
                            return;
                          }
                          dispatch_async(dispatch_get_main_queue(), ^{
                            presentAlert();
                            [self postAlertBanner];
                            self.alertBannerRepost = [NSTimer scheduledTimerWithTimeInterval:2.0
                                                                                      target:self
                                                                                    selector:@selector(postAlertBanner)
                                                                                    userInfo:nil
                                                                                     repeats:YES];
                          });
                        }];
}

- (void)postAlertBanner {
  UNMutableNotificationContent *content = [[UNMutableNotificationContent alloc] init];
  content.title = @"Agent Device banner";
  content.body = @"Shown over the alert fixture";
  UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:NSUUID.UUID.UUIDString
                                                                        content:content
                                                                        trigger:nil];
  [UNUserNotificationCenter.currentNotificationCenter addNotificationRequest:request withCompletionHandler:nil];
}

- (void)stopAlertBanner {
  if (self.alertBannerRepost == nil) {
    return;
  }
  [self.alertBannerRepost invalidate];
  self.alertBannerRepost = nil;
  [UNUserNotificationCenter.currentNotificationCenter removeAllDeliveredNotifications];
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
       willPresentNotification:(UNNotification *)notification
         withCompletionHandler:(void (^)(UNNotificationPresentationOptions options))completionHandler {
  (void)center;
  (void)notification;
  completionHandler(UNNotificationPresentationOptionBanner);
}

- (void)postReplyNotification {
  UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
  center.delegate = self;
  UNTextInputNotificationAction *reply = [UNTextInputNotificationAction actionWithIdentifier:@"reply"
                                                                                    title:@"Reply"
                                                                                  options:0
                                                                     textInputButtonTitle:@"Send"
                                                                     textInputPlaceholder:@"Reply"];
  UNNotificationCategory *category = [UNNotificationCategory categoryWithIdentifier:@"message"
                                                                            actions:@[reply]
                                                                  intentIdentifiers:@[]
                                                                            options:0];
  [center setNotificationCategories:[NSSet setWithObject:category]];
  [center requestAuthorizationWithOptions:UNAuthorizationOptionAlert completionHandler:^(BOOL granted, NSError *error) {
    if (!granted) return;
    UNMutableNotificationContent *content = [UNMutableNotificationContent new];
    content.title = @"Reply test";
    content.categoryIdentifier = category.identifier;
    UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:@"reply" content:content trigger:nil];
    if ([NSProcessInfo.processInfo.arguments containsObject:@"--background-reply"]) {
      [NSNotificationCenter.defaultCenter addObserverForName:UIApplicationDidEnterBackgroundNotification
                                                     object:nil
                                                      queue:nil
                                                 usingBlock:^(NSNotification *note) {
        [center addNotificationRequest:request withCompletionHandler:nil];
      }];
      dispatch_async(dispatch_get_main_queue(), ^{ self.label.text = @"Ready to background"; });
    } else {
      [center addNotificationRequest:request withCompletionHandler:nil];
    }
  }];
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
    didReceiveNotificationResponse:(UNNotificationResponse *)response
             withCompletionHandler:(void (^)(void))completionHandler {
  dispatch_async(dispatch_get_main_queue(), ^{
    if ([response isKindOfClass:UNTextInputNotificationResponse.class]) {
      self.label.text = [@"Reply: " stringByAppendingString:((UNTextInputNotificationResponse *)response).userText];
    }
    completionHandler();
  });
}

- (void)updateAlertActionStatus {
  self.alertActionStatus.text = [NSString stringWithFormat:@"First actions: %lu; replacement actions: %lu",
                                                         (unsigned long)self.firstAlertActions,
                                                         (unsigned long)self.replacementAlertActions];
}

- (void)updateTextEntryWriteBackStatus {
  NSTimeInterval burstSpan = self.textEntryLastEditTime - self.textEntryBurstStartTime;
  self.textEntryWriteBackStatus.text = [NSString
    stringWithFormat:@"write-backs=%lu burst-edits=%lu burst-ms=%lu min-gap-ms=%lu total-edits=%lu",
                     (unsigned long)self.textEntryWriteBacks,
                     (unsigned long)self.textEntryBurstEdits,
                     (unsigned long)llround(burstSpan * 1000),
                     (unsigned long)llround(self.textEntryBurstMinGap * 1000),
                     (unsigned long)self.textEntryTotalEdits];
}

// One 18x18 container carrying an identity, with an accessibility-hidden 18x18 decoration box
// inside it that holds a 23.6x23.6 glyph centered on the container: the glyph overflows the
// container by 2.8 pt on every side, so the hit test at the container's centre answers the glyph,
// which carries no identity of its own. The container takes the tap through its gesture
// recognizer, as a Pressable takes a tap on its own decoration. `withOverlay` adds an independent
// 60x60 control over the container's centre, so the overlay, not the container, receives the tap.
- (void)addCoverLabContainerWithIdentifier:(NSString *)identifier
                                     label:(NSString *)label
                                   originY:(CGFloat)originY
                               withOverlay:(BOOL)withOverlay {
  UIView *container = [[UIView alloc] initWithFrame:CGRectMake(40, originY, 18, 18)];
  container.isAccessibilityElement = YES;
  container.accessibilityIdentifier = identifier;
  container.accessibilityLabel = label;
  [container addGestureRecognizer:[[UITapGestureRecognizer alloc]
                                      initWithTarget:self
                                      action:@selector(agentDeviceCoverLabContainerTapped:)]];
  [self.view addSubview:container];

  UIView *decoration = [[UIView alloc] initWithFrame:CGRectMake(0, 0, 18, 18)];
  decoration.accessibilityElementsHidden = YES;
  [container addSubview:decoration];

  UIView *glyph = [[UIView alloc] initWithFrame:CGRectMake(-2.8, -2.8, 23.6, 23.6)];
  glyph.layer.borderColor = UIColor.separatorColor.CGColor;
  glyph.layer.borderWidth = 0.42;
  [decoration addSubview:glyph];

  if (withOverlay) {
    UIView *overlay = [[UIView alloc] initWithFrame:CGRectMake(19, originY - 21, 60, 60)];
    overlay.isAccessibilityElement = YES;
    overlay.accessibilityIdentifier = @"cover-lab-overlay";
    overlay.accessibilityLabel = @"Cover lab overlay";
    [overlay addGestureRecognizer:[[UITapGestureRecognizer alloc]
                                      initWithTarget:self
                                      action:@selector(agentDeviceCoverLabOverlayTapped:)]];
    [self.view addSubview:overlay];
  }
}

// A 40x40 container with an identifier and a tap handler that is no accessibility element. Its small
// accessible text sits in an unnamed 46x46 wrapper that overflows the container by 3 pt on every side.
- (void)addCoverLabTextContainer {
  UIView *container = [[UIView alloc] initWithFrame:CGRectMake(120, 200, 40, 40)];
  container.accessibilityIdentifier = @"cover-lab-text-container";
  [container addGestureRecognizer:[[UITapGestureRecognizer alloc]
                                      initWithTarget:self
                                      action:@selector(agentDeviceCoverLabContainerTapped:)]];
  UIView *wrapper = [[UIView alloc] initWithFrame:CGRectMake(-3, -3, 46, 46)];
  UILabel *text = [[UILabel alloc] initWithFrame:CGRectMake(13, 13, 20, 20)];
  text.text = @"Go";
  [wrapper addSubview:text];
  [container addSubview:wrapper];
  [self.view addSubview:container];
}

- (void)agentDeviceCoverLabContainerTapped:(UITapGestureRecognizer *)recognizer {
  self.label.text = @"container tapped";
}

- (void)agentDeviceCoverLabOverlayTapped:(UITapGestureRecognizer *)recognizer {
  self.label.text = @"overlay tapped";
}

- (void)presentAlertFixtureReplacement:(BOOL)replacement {
  NSArray<NSString *> *arguments = NSProcessInfo.processInfo.arguments;
  BOOL sameTitle = [arguments containsObject:@"--agent-device-alert-same-title"];
  BOOL sameBody = [arguments containsObject:@"--agent-device-alert-same-body"];
  NSString *title = replacement && !sameTitle ? @"Next confirmation" : @"First confirmation";
  NSString *body = replacement && !sameBody ? @"Second request" : @"First request";
  UIAlertController *alert = [UIAlertController alertControllerWithTitle:title
                                                               message:body
                                                        preferredStyle:UIAlertControllerStyleAlert];
  __weak UIAlertController *weakAlert = alert;
  for (NSString *buttonTitle in @[@"Cancel", @"OK"]) {
    UIAlertActionStyle style = [buttonTitle isEqualToString:@"Cancel"]
        ? UIAlertActionStyleCancel : UIAlertActionStyleDefault;
    UIAlertAction *button = [UIAlertAction actionWithTitle:buttonTitle style:style handler:^(UIAlertAction *action) {
      (void)action;
      if (!replacement) {
        self.alertActivationBusyAnswer.text = self.alertActivationBusyBackstop != nil
            ? @"Answered while busy" : @"Answered after the app went idle";
      }
      [self stopAlertActivationBusy];
      [self stopAlertBanner];
      if (replacement) {
        self.replacementAlertActions += 1;
      } else {
        self.firstAlertActions += 1;
      }
      [self updateAlertActionStatus];
      if (!replacement) {
        [weakAlert dismissViewControllerAnimated:NO completion:^{
          [self presentAlertFixtureReplacement:YES];
        }];
      }
    }];
    button.enabled = ![arguments containsObject:@"--agent-device-alert-replacement-disabled-buttons"];
    [alert addAction:button];
  }
  [self presentViewController:alert animated:NO completion:nil];
}

- (void)presentAlertDeclineChoiceFixture {
  BOOL affirmativeOnly =
      [NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-alert-affirmative-only"];
  BOOL frontDialog = [NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-alert-front-dialog"];
  BOOL halfSheet = [NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-alert-half-sheet"];
  if (AgentDeviceLongTableFixture.rowCount > 0) {
    AgentDeviceLongTableFixture *table = [AgentDeviceLongTableFixture new];
    table.answer = self.alertDeclineAnswer;
    [self addChildViewController:table];
    table.view.frame = self.view.bounds;
    [self.view insertSubview:table.view atIndex:0];
  }
  UIViewController *alert =
      frontDialog || halfSheet ? RunnerAlertHalfSheetFixture(self.alertDeclineAnswer)
      : [NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-alert-popup-dialog"]
          ? RunnerAlertPopupDialogFixture(self.label, self.alertDeclineAnswer)
          : RunnerAlertDeclineChoiceFixture(affirmativeOnly, self.alertDeclineAnswer);
  if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-alert-pass-through"]) {
    UILabel *answer = self.alertDeclineAnswer;
    UIAction *action = [UIAction actionWithTitle:@"Cancel" image:nil identifier:nil handler:^(UIAction *sender) {
      (void)sender;
      answer.text = @"Pressed behind";
    }];
    UIButton *behind = [UIButton buttonWithType:UIButtonTypeSystem primaryAction:action];
    behind.frame = CGRectMake(40, 600, 240, 44);
    [self.view addSubview:behind];
    alert.popoverPresentationController.passthroughViews = @[ self.view ];
  }
  [self presentViewController:alert animated:NO completion:^{
    if (!frontDialog) return;
    // The shape of a transparent React Native Modal: no dismiss region of its own.
    UIViewController *dialog = RunnerAlertViewFixture(@"Discard changes?", @[ @"Discard", @"Keep" ], self.alertDeclineAnswer);
    dialog.view.backgroundColor = UIColor.clearColor;
    dialog.modalPresentationStyle = UIModalPresentationOverFullScreen;
    [alert presentViewController:dialog animated:NO completion:nil];
  }];
}

- (void)viewDidAppear:(BOOL)animated {
  [super viewDidAppear:animated];
  if (!self.alertFixtureStarted &&
      [NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-text-entry-notification"]) {
    self.alertFixtureStarted = YES;
    self.textEntryField.text = @"draft";
    [self postReplyNotification];
  }
  if (!self.alertFixtureStarted &&
      [NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-back-navigation-bar"]) {
    self.alertFixtureStarted = YES;
    BOOL customBackItem = [NSProcessInfo.processInfo.arguments containsObject:@"--custom-back-item"];
    BOOL blockedBack = [NSProcessInfo.processInfo.arguments containsObject:@"--blocked-back"];
    UIViewController *fixture = [NSProcessInfo.processInfo.arguments containsObject:@"--two-stacks"]
        ? [AgentDeviceTwoStacksBackFixture new]
        : [[AgentDeviceBackNavigationFixture alloc] initWithCustomBackItem:customBackItem blockedBack:blockedBack];
    fixture.modalPresentationStyle = UIModalPresentationFullScreen;
    [self presentViewController:fixture animated:NO completion:nil];
  }
  if (!self.alertFixtureStarted &&
      ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-alert-decline-choice"] ||
       [NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-alert-affirmative-only"])) {
    self.alertFixtureStarted = YES;
    [self presentAlertDeclineChoiceFixture];
  }
  // Two buttons share one label, the first disabled: the labeled choice must resolve the enabled
  // button, not the first handle the label query answers.
  if (!self.alertFixtureStarted &&
      [NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-alert-duplicate-label"]) {
    self.alertFixtureStarted = YES;
    UIAlertController *alert = [UIAlertController alertControllerWithTitle:@"Duplicate labels"
                                                                 message:@"Two buttons share one label"
                                                              preferredStyle:UIAlertControllerStyleAlert];
    UIAlertAction *disabled = [UIAlertAction actionWithTitle:@"OK" style:UIAlertActionStyleDefault handler:nil];
    disabled.enabled = NO;
    [alert addAction:disabled];
    [alert addAction:[UIAlertAction actionWithTitle:@"OK" style:UIAlertActionStyleDefault handler:nil]];
    [self presentViewController:alert animated:NO completion:nil];
  }
  if (!self.alertFixtureStarted &&
      [NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-alert-replacement-regression"]) {
    self.alertFixtureStarted = YES;
    dispatch_block_t presentAlert = ^{
      [self presentAlertFixtureReplacement:NO];
      if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-alert-activation-busy"]) {
        [self startAlertActivationBusy];
      }
    };
    if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-alert-banner"]) {
      [self startAlertBannerThen:presentAlert];
    } else {
      presentAlert();
    }
  }
}

// How fast an app that owns this field's value can acknowledge edits: one render per window, passed
// by the test as `--agent-device-text-entry-acknowledge-window <seconds>`. An edit that arrives
// inside that window overtook the render still in flight, so the value that render commits predates
// it and writing it erases the characters that got ahead of the app. The app then reads its own
// erasure back into its model, which is why the field stays wrong instead of healing when the burst
// finishes. The window is decided at the edit rather than scheduled, so a loaded host, which
// stretches the gaps between characters, can only make this app keep up better.
static NSTimeInterval AgentDeviceTextEntryAcknowledgeWindow(void) {
  NSArray<NSString *> *arguments = NSProcessInfo.processInfo.arguments;
  NSUInteger index = [arguments indexOfObject:@"--agent-device-text-entry-acknowledge-window"];
  return index == NSNotFound || index + 1 >= arguments.count ? 0 : [arguments[index + 1] doubleValue];
}

// Edits further apart than this belong to different bursts: one runner command's characters arrive
// well inside it, and two commands are separated by at least a commit-wait poll and a status read.
static const NSTimeInterval AgentDeviceTextEntryBurstBreakSeconds = 1.0;
static const NSUInteger AgentDeviceTextEntryAutoSubmitLength = 6;

static const CGFloat AgentDeviceTextEntryFieldTopInset = 24;
static const CGFloat AgentDeviceTextEntryFieldHeight = 44;
static const CGFloat AgentDeviceTextEntryNeighbourGap = 16;

static UITextField *AgentDeviceOverlappingSheetField(NSString *identifier, NSString *text) {
  UITextField *field = [[UITextField alloc] init];
  field.accessibilityIdentifier = identifier;
  field.text = text;
  field.borderStyle = UITextBorderStyleRoundedRect;
  field.translatesAutoresizingMaskIntoConstraints = NO;
  return field;
}

// Long enough that a read made right after the tap still finds focus where it was, and well inside
// the runner's 2 s wait for focus to land.
static const NSTimeInterval AgentDevicePopoverLateFocusSeconds = 1.0;

// The fields with this delegate: under `--agent-device-text-entry-overlapping-sheet-refuses-focus`,
// the sheet's field, which never takes focus; under
// `--agent-device-text-entry-overlapping-popover-covered-late-focus`, the popover's field, which takes
// focus a beat after the tap that asked for it, as a field whose focus goes through app code can.
- (BOOL)textFieldShouldBeginEditing:(UITextField *)textField {
  if (![textField.accessibilityIdentifier isEqualToString:@"agent-device-popover-input"]) {
    return NO;
  }
  if (self.popoverLateFocusGranted) {
    self.popoverLateFocusGranted = NO;
    return YES;
  }
  __weak AgentDeviceRunnerFixtureViewController *weakSelf = self;
  __weak UITextField *weakField = textField;
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(AgentDevicePopoverLateFocusSeconds * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
    weakSelf.popoverLateFocusGranted = YES;
    [weakField becomeFirstResponder];
  });
  return NO;
}

- (void)agentDeviceTextEntryDidChange:(UITextField *)textField {
  if (self.maskedDeliveryStatus != nil) {
    self.maskedDeliveryStatus.text = [textField.text hasSuffix:@"not-a-secret-123"] ? @"delivered" : @"pending";
  }
  if (self.maskedTextLengthStatus != nil) {
    self.maskedTextLengthStatus.text = [NSString stringWithFormat:@"length=%lu", (unsigned long)textField.text.length];
  }
  // A field whose app owns its value, the way a controlled React Native `TextInput` does. A burst
  // typed faster than the app renders loses the characters that arrived while a render was in
  // flight, and the field settles stable short of the request.
  if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-text-entry-app-owned-value"]) {
    self.textEntryTotalEdits += 1;
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    NSTimeInterval gap = now - self.textEntryLastEditTime;
    BOOL overtookARender = self.textEntryRenderedValue != nil && gap < self.textEntryAcknowledgeWindowSeconds;
    if (self.textEntryBurstEdits == 0 || gap > AgentDeviceTextEntryBurstBreakSeconds) {
      self.textEntryBurstStartTime = now;
      self.textEntryBurstEdits = 0;
      self.textEntryBurstMinGap = 0;
    } else if (self.textEntryBurstEdits == 1 || gap < self.textEntryBurstMinGap) {
      self.textEntryBurstMinGap = gap;
    }
    self.textEntryBurstEdits += 1;
    self.textEntryLastEditTime = now;
    if (overtookARender) {
      if (![textField.text isEqualToString:self.textEntryRenderedValue]) {
        textField.text = self.textEntryRenderedValue;
        self.textEntryWriteBacks += 1;
      }
    } else {
      self.textEntryRenderedValue = [textField.text copy];
    }
    [self updateTextEntryWriteBackStatus];
  }
  self.textEntryDigitSlots.text = textField.text;
  if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-text-entry-disappear-after-input"] &&
      textField.text.length > 0) {
    [textField removeFromSuperview];
  }
  // An auto-submitting one-time-code field: the last digit navigates away, to a screen whose own
  // input takes the code field's place or to one without an input. `replace-after-input` is the
  // same navigation landing before the code is complete, and `populated-successor` the same on any
  // edit, clearing included, to a screen whose input already holds a value.
  NSArray<NSString *> *arguments = NSProcessInfo.processInfo.arguments;
  BOOL codeComplete = textField.text.length >= AgentDeviceTextEntryAutoSubmitLength;
  if (textField.superview == nil) {
    return;
  }
  if (codeComplete && !self.textEntryDroppedFinalDigit &&
      [arguments containsObject:@"--agent-device-text-entry-drop-final-digit-once"]) {
    self.textEntryDroppedFinalDigit = YES;
    textField.text = [textField.text substringToIndex:AgentDeviceTextEntryAutoSubmitLength - 1];
    return;
  }
  if (self.textEntrySubmitStatus != nil &&
      AgentDeviceDigitCount(textField.text, textField.text.length) == AgentDeviceTextEntryAutoSubmitLength &&
      textField.text.length == AgentDeviceTextEntryAutoSubmitLength) {
    self.textEntrySubmits += 1;
    self.textEntrySubmitStatus.text = [NSString stringWithFormat:@"%lu", (unsigned long)self.textEntrySubmits];
    textField.text = @"";
  }
  if ((codeComplete && [arguments containsObject:@"--agent-device-text-entry-auto-submit"]) ||
      (textField.text.length > 0 && [arguments containsObject:@"--agent-device-text-entry-replace-after-input"]) ||
      [arguments containsObject:@"--agent-device-text-entry-populated-successor"]) {
    [self replaceTextEntryFieldWithNextScreenInput:textField];
  } else if (codeComplete &&
             [arguments containsObject:@"--agent-device-text-entry-auto-submit-without-successor"]) {
    [textField removeFromSuperview];
  }
}

- (void)replaceTextEntryFieldWithNextScreenInput:(UITextField *)textField {
  UITextField *nextScreenField = [[UITextField alloc] initWithFrame:textField.frame];
  if (![NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-text-entry-unnamed-input"]) {
    nextScreenField.accessibilityIdentifier = @"agent-device-auto-submit-next-screen-input";
  }
  if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-text-entry-populated-successor"]) {
    nextScreenField.text = @"next screen value";
  }
  nextScreenField.borderStyle = UITextBorderStyleRoundedRect;
  [textField.superview addSubview:nextScreenField];
  [textField removeFromSuperview];
  [nextScreenField becomeFirstResponder];
}

// The same navigation as `replace-after-input`, landing when a test presses the button instead of on
// an edit, so the test decides which runner step it lands between.
- (void)agentDeviceTextEntryReplaceDidPress:(UIButton *)sender {
  (void)sender;
  if (self.textEntryField.superview != nil) {
    [self replaceTextEntryFieldWithNextScreenInput:self.textEntryField];
  }
}

// Stops answering the element-type query that found it, the moment it takes focus, under
// `--agent-device-text-entry-unqueryable-on-focus`. #3060's Flutter password field reaches this shape
// because its two accessibility channels disagree once focused — `TextField` through the legacy
// attributes, `Other` through the modern ones — and what either channel leaves behind is the same:
// the tap's element answers the query that resolved it up to the gesture and refuses it after, so a
// read of it after dispatching records an XCTest failure instead of describing the tap that already
// landed. The field keeps first-responder, so a test still needs a witness that is not the
// accessibility tree to tell the gesture landed: `agent-device-text-entry-focus` is a label this
// method fills in from the field's own delegate callback.
- (void)agentDeviceTextEntryBecomesUnqueryable:(UITextField *)textField {
  self.textEntryFocusWitness.text = @"focus";
  textField.hidden = YES;
}

// Moves the field up by its own height plus the gap below it when it gains focus, the way keyboard
// avoidance or a bottom sheet extending above the keyboard does, so the neighbouring field slides
// into the point the focus tap hit.
- (void)agentDeviceTextEntryDidBeginEditing:(UITextField *)textField {
  [self moveTextEntryFieldUp];
}

// Moves the field once text arrives, the way an iOS 26 bottom search bar rises above the keyboard
// on the first character: the focus tap and the pre-entry read both find it where it started.
- (void)agentDeviceTextEntryMovesOnInput:(UITextField *)textField {
  if (textField.text.length > 0) {
    [self moveTextEntryFieldUp];
  }
}

- (void)moveTextEntryFieldUp {
  self.textEntryFieldTop.constant =
      AgentDeviceTextEntryFieldTopInset - AgentDeviceTextEntryFieldHeight - AgentDeviceTextEntryNeighbourGap;
  [self.view layoutIfNeeded];
}

- (void)agentDeviceMaskedToggleDidPress:(UIButton *)sender {
  (void)sender;
  self.maskedTogglePresses += 1;
  [self updateMaskedToggleStatus];
}

- (void)agentDeviceTapWitnessDidPress:(UIButton *)sender {
  (void)sender;
  self.tapWitnessPresses += 1;
  [self updateTapWitnessStatus];
}

- (void)updateTapWitnessStatus {
  self.tapWitnessStatus.text =
      [NSString stringWithFormat:@"presses=%lu", (unsigned long)self.tapWitnessPresses];
}

- (void)updateMaskedToggleStatus {
  self.maskedToggleStatus.text =
      [NSString stringWithFormat:@"presses=%lu", (unsigned long)self.maskedTogglePresses];
}

- (void)navigationBackSwiped:(UIScreenEdgePanGestureRecognizer *)recognizer {
  if (recognizer.state == UIGestureRecognizerStateEnded) {
    // A back navigation redraws most of the screen, so the fixture repaints all of it too.
    self.view.backgroundColor = UIColor.systemTealColor;
    self.navigationBackStatus.text = @"Back performed";
  }
}

- (void)agentDeviceWillAttachToWindow:(UIWindow *)window {
  if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-dismiss-popup-window"]) {
    window.accessibilityIdentifier = @"Dismiss popup";
  }
  // A second window the app keeps visible, so `app.windows` reports the main window and this one.
  // Window order is what the resolver walks, and a candidate behind the answer must never be read.
  if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-second-window"]) {
    UIWindow *second = [[UIWindow alloc] initWithWindowScene:window.windowScene];
    second.frame = window.windowScene.coordinateSpace.bounds;
    second.accessibilityIdentifier = @"agent-device-second-window";
    second.rootViewController = [UIViewController new];
    self.secondWindow = second;
    [second makeKeyAndVisible];
  }
}

- (void)viewDidLoad {
  [super viewDidLoad];

  UILabel *label = self.label;

  // Keep the fixture behind a launch argument so normal runner snapshots remain unchanged. A
  // left-edge pan stands in for UIKit's interactive pop: it begins only for an edge-masked touch.
  if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-back-regression"]) {
    self.navigationBackStatus = label;
    label.accessibilityIdentifier = @"agent-device-back-status";
    UIScreenEdgePanGestureRecognizer *edgePan =
        [[UIScreenEdgePanGestureRecognizer alloc] initWithTarget:self action:@selector(navigationBackSwiped:)];
    edgePan.edges = UIRectEdgeLeft;
    [self.view addGestureRecognizer:edgePan];
    // `--animating` keeps the whole screen changing on its own, as a launch that is still rendering:
    // 16 bands take independent random shades, so no two samples of the screen match.
    if ([NSProcessInfo.processInfo.arguments containsObject:@"--animating"]) {
      NSMutableArray<UIView *> *bands = [NSMutableArray array];
      CGRect bounds = self.view.bounds;
      for (NSUInteger index = 0; index < 16; index++) {
        UIView *band = [[UIView alloc] initWithFrame:CGRectMake(
            0, bounds.size.height * index / 16, bounds.size.width, bounds.size.height / 16)];
        band.autoresizingMask = UIViewAutoresizingFlexibleWidth;
        [self.view insertSubview:band atIndex:0];
        [bands addObject:band];
      }
      [self.animationTimer invalidate];
      self.animationTimer = [NSTimer scheduledTimerWithTimeInterval:0.05 repeats:YES block:^(NSTimer *timer) {
        for (UIView *band in bands) {
          band.backgroundColor = [UIColor colorWithWhite:arc4random_uniform(256) / 255.0 alpha:1];
        }
      }];
    }
  }
  // `--slow-toggle` repaints the whole screen every 0.45 s, as a carousel does: a run of quiet samples
  // shorter than the back swipe's still span must not pass it for settled. Without
  // `--agent-device-back-regression` nothing answers the swipe, so only the repaint changes the screen.
  // The repaints fall on whole multiples of 0.45 s of the wall clock, which the test process shares,
  // so a test can start at a chosen phase of the cycle. The shade steps through 8 grays by wall-clock
  // period, so two samples on either side of a stall of a few periods still differ.
  if ([NSProcessInfo.processInfo.arguments containsObject:@"--slow-toggle"]) {
    __weak UIView *view = self.view;
    NSTimeInterval period = 0.45;
    NSDate *firstRepaint =
        [NSDate dateWithTimeIntervalSince1970:(floor(NSDate.date.timeIntervalSince1970 / period) + 1) * period];
    [self.animationTimer invalidate];
    self.animationTimer = [[NSTimer alloc] initWithFireDate:firstRepaint interval:period repeats:YES block:^(NSTimer *timer) {
      // NSTimer fires at or after its slot, never before: floor names the slot a late callback
      // belongs to, so a late callback and the next on-time one never share a shade. The 1e-3
      // keeps float error just below a slot boundary in that slot.
      long long step = (long long)floor(NSDate.date.timeIntervalSince1970 / period + 1e-3) % 8;
      view.backgroundColor = [UIColor colorWithWhite:step / 7.0 alpha:1];
    }];
    [NSRunLoop.mainRunLoop addTimer:self.animationTimer forMode:NSRunLoopCommonModes];
  }

  if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-alert-replacement-regression"]) {
    self.alertActionStatus = label;
    label.accessibilityIdentifier = @"agent-device-alert-actions";
    [self updateAlertActionStatus];
  }

  if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-alert-decline-choice"] ||
      [NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-alert-affirmative-only"]) {
    UILabel *declineAnswer = [[UILabel alloc] init];
    declineAnswer.text = @"Unanswered";
    declineAnswer.accessibilityIdentifier = @"agent-device-alert-decline-answer";
    declineAnswer.translatesAutoresizingMaskIntoConstraints = NO;
    [self.view addSubview:declineAnswer];
    [NSLayoutConstraint activateConstraints:@[
      [declineAnswer.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
      [declineAnswer.topAnchor constraintEqualToAnchor:label.bottomAnchor constant:24],
    ]];
    self.alertDeclineAnswer = declineAnswer;
  }

  if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-alert-activation-busy"]) {
    UILabel *busyAnswer = [[UILabel alloc] init];
    busyAnswer.text = @"Unanswered";
    busyAnswer.accessibilityIdentifier = @"agent-device-alert-busy-answer";
    busyAnswer.translatesAutoresizingMaskIntoConstraints = NO;
    [self.view addSubview:busyAnswer];
    [NSLayoutConstraint activateConstraints:@[
      [busyAnswer.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
      [busyAnswer.topAnchor constraintEqualToAnchor:label.bottomAnchor constant:24],
    ]];
    self.alertActivationBusyAnswer = busyAnswer;
  }

  if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-keyboard-busy"]) {
    UITextField *field = [[UITextField alloc] init];
    field.accessibilityIdentifier = @"agent-device-keyboard-busy-input";
    field.placeholder = @"Busy while editing";
    field.borderStyle = UITextBorderStyleRoundedRect;
    UIToolbar *accessory = [[UIToolbar alloc] initWithFrame:CGRectMake(0, 0, 320, 44)];
    accessory.items = @[
      [[UIBarButtonItem alloc] initWithBarButtonSystemItem:UIBarButtonSystemItemFlexibleSpace target:nil action:nil],
      [[UIBarButtonItem alloc] initWithTitle:@"Done"
                                       style:UIBarButtonItemStyleDone
                                      target:self
                                      action:@selector(keyboardBusyDonePressed)],
    ];
    field.inputAccessoryView = accessory;
    [field addTarget:self action:@selector(startKeyboardBusy) forControlEvents:UIControlEventEditingDidBegin];
    [field addTarget:self
                  action:@selector(keyboardBusyReturnPressed)
        forControlEvents:UIControlEventEditingDidEndOnExit];
    UILabel *answer = [[UILabel alloc] init];
    answer.text = @"Unanswered";
    answer.accessibilityIdentifier = @"agent-device-keyboard-busy-answer";
    AgentDeviceAddKeyboardFieldWithAnswer(self.view, field, answer, label);
    self.keyboardBusyField = field;
    self.keyboardBusyAnswer = answer;
  }

  NSArray<NSString *> *launchArguments = NSProcessInfo.processInfo.arguments;
  if ([launchArguments containsObject:@"--agent-device-keyboard-webview"]) {
    WKWebView *webView = [[WKWebView alloc] init];
    webView.translatesAutoresizingMaskIntoConstraints = NO;
    [self.view addSubview:webView];
    UILayoutGuide *safeArea = self.view.safeAreaLayoutGuide;
    [NSLayoutConstraint activateConstraints:@[
      [webView.topAnchor constraintEqualToAnchor:safeArea.topAnchor],
      [webView.leadingAnchor constraintEqualToAnchor:safeArea.leadingAnchor],
      [webView.trailingAnchor constraintEqualToAnchor:safeArea.trailingAnchor],
      [webView.bottomAnchor constraintEqualToAnchor:safeArea.bottomAnchor],
    ]];
    [webView loadHTMLString:@"<meta name='viewport' content='width=device-width'>"
      "<input aria-label='Web Search' enterkeyhint='search'>"
      "<p id='result'>No Return</p>"
      "<script>let count = 0; const input = document.querySelector('input');"
      "input.onkeydown = (event) => { if (event.key === 'Enter') {"
      "document.querySelector('#result').textContent = 'Return ' + ++count; } };</script>"
      baseURL:nil];
  }
  NSUInteger doneReturnFlag = [launchArguments indexOfObject:@"--agent-device-keyboard-done-return"];
  if (doneReturnFlag != NSNotFound) {
    NSString *accessoryShape = doneReturnFlag + 1 < launchArguments.count ? launchArguments[doneReturnFlag + 1] : @"";
    UITextField *field = [[UITextField alloc] init];
    field.accessibilityIdentifier = @"agent-device-keyboard-done-return-input";
    field.placeholder = @"Return key is Done";
    field.borderStyle = UITextBorderStyleRoundedRect;
    field.returnKeyType = UIReturnKeyDone;
    UILabel *answer = [[UILabel alloc] init];
    answer.text = @"Unanswered";
    answer.accessibilityIdentifier = @"agent-device-keyboard-done-return-answer";
    __weak UITextField *weakField = field;
    __weak UILabel *weakAnswer = answer;
    [field addAction:[UIAction actionWithHandler:^(__kindof UIAction *action) {
            weakAnswer.text = @"Submitted";
            [weakField resignFirstResponder];
          }]
        forControlEvents:UIControlEventEditingDidEndOnExit];
    if ([accessoryShape isEqualToString:@"accessory"]) {
      UIToolbar *accessory = [[UIToolbar alloc] initWithFrame:CGRectMake(0, 0, 320, 44)];
      accessory.items = @[
        [[UIBarButtonItem alloc] initWithBarButtonSystemItem:UIBarButtonSystemItemFlexibleSpace
                                                      target:nil
                                                      action:nil],
        [[UIBarButtonItem alloc]
            initWithPrimaryAction:[UIAction actionWithTitle:@"Done"
                                                      image:nil
                                                 identifier:nil
                                                    handler:^(__kindof UIAction *action) {
                                                      weakAnswer.text = @"Accessory";
                                                      [weakField resignFirstResponder];
                                                    }]],
      ];
      field.inputAccessoryView = accessory;
    }
    AgentDeviceAddKeyboardFieldWithAnswer(self.view, field, answer, label);
    if ([accessoryShape isEqualToString:@"adjacent-app-button"]) {
      UIButton *screenDone = [UIButton buttonWithType:UIButtonTypeSystem];
      screenDone.accessibilityIdentifier = @"agent-device-adjacent-done";
      [screenDone setTitle:@"Done" forState:UIControlStateNormal];
      [screenDone addAction:[UIAction actionWithHandler:^(__kindof UIAction *action) {
                       weakAnswer.text = @"Screen";
                       [weakField resignFirstResponder];
                     }]
            forControlEvents:UIControlEventTouchUpInside];
      screenDone.translatesAutoresizingMaskIntoConstraints = NO;
      [self.view addSubview:screenDone];
      [NSLayoutConstraint activateConstraints:@[
        [screenDone.bottomAnchor constraintEqualToAnchor:self.view.keyboardLayoutGuide.topAnchor constant:-6],
        [screenDone.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor constant:-16],
      ]];
    }
  }

  // A text field nested far deeper than XCTest's whole-app snapshot can read, so the keyboard's own
  // snapshot is the only read that works while its field has focus.
  if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-keyboard-deep-tree"]) {
    UIView *parent = self.view;
    for (NSUInteger depth = 0; depth < 70; depth++) {
      UIView *group = [[UIView alloc] initWithFrame:parent.bounds];
      group.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
      group.accessibilityContainerType = UIAccessibilityContainerTypeSemanticGroup;
      [parent addSubview:group];
      parent = group;
    }
    UITextField *deepField = [[UITextField alloc] initWithFrame:CGRectMake(40, 140, 260, 44)];
    deepField.accessibilityIdentifier = @"agent-device-keyboard-deep-input";
    deepField.placeholder = @"Deep field";
    deepField.borderStyle = UITextBorderStyleRoundedRect;
    [parent addSubview:deepField];
  }

  // The shape React Native gives a `Pressable` around `TextInput`s: container > plain `content` view >
  // inputs. The container keeps the inputs out of the tree, while a touch still reaches them. Without
  // `content`, the inputs would be direct subviews of the container, and the tree would list them.
  if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-hidden-inputs"]) {
    UIView *container = [[UIView alloc] initWithFrame:CGRectMake(20, 120, 300, 54)];
    container.isAccessibilityElement = YES;
    container.accessibilityIdentifier = @"hidden-inputs-container";
    container.accessibilityLabel = @"Two inputs";
    [self.view addSubview:container];
    UIView *content = [[UIView alloc] initWithFrame:container.bounds];
    [container addSubview:content];
    UITextField *visible = [[UITextField alloc] initWithFrame:CGRectMake(20, 190, 300, 44)];
    visible.accessibilityIdentifier = @"visible-input";
    visible.borderStyle = UITextBorderStyleRoundedRect;
    [self.view addSubview:visible];
    for (NSUInteger index = 0; index < 2; index++) {
      UITextField *field = [[UITextField alloc] initWithFrame:CGRectMake(10 + index * 100, 10, 90, 34)];
      field.accessibilityIdentifier = @[@"hidden-first", @"hidden-second"][index];
      field.secureTextEntry = index == 1;
      field.borderStyle = UITextBorderStyleRoundedRect;
      [content addSubview:field];
    }
  }

  if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-native-states"]) {
    for (NSUInteger index = 0; index < 3; index++) {
      UITextField *field = [[UITextField alloc] initWithFrame:CGRectMake(40, 120 + index * 60, 260, 44)];
      field.accessibilityIdentifier = @[@"native-field", @"native-secure", @"native-disabled"][index];
      field.placeholder = @"Native input";
      field.secureTextEntry = index == 1;
      field.enabled = index != 2;
      field.borderStyle = UITextBorderStyleRoundedRect;
      [self.view addSubview:field];
    }
    for (NSUInteger index = 0; index < 2; index++) {
      UISwitch *toggle = [[UISwitch alloc] initWithFrame:CGRectMake(40, 340 + index * 60, 60, 40)];
      toggle.accessibilityIdentifier = index == 0 ? @"native-off" : @"native-on";
      toggle.on = index == 1;
      [self.view addSubview:toggle];
    }
  }

  // `--agent-device-cover-lab` builds the #5533 descendant shape twice: an 18x18 container whose
  // accessibility-hidden decoration overflows it by a 23.6x23.6 glyph, once alone, where the
  // glyph is the target's own child, and once under an independent overlay control, whose name
  // ends the search before any parent run is read.
  if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-cover-lab"]) {
    self.label.accessibilityIdentifier = @"cover-lab-status";
    self.label.text = @"cover lab";
    [self addCoverLabContainerWithIdentifier:@"cover-lab-descendant"
                                       label:@"Cover lab descendant"
                                     originY:200
                                 withOverlay:NO];
    [self addCoverLabContainerWithIdentifier:@"cover-lab-overlay-target"
                                       label:@"Cover lab overlay target"
                                     originY:320
                                 withOverlay:YES];
    [self addCoverLabTextContainer];
  }

  if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-text-entry-regression"]) {
    BOOL digitCountValue =
        [NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-text-entry-digit-count-value"];
    BOOL digitGroupingValue =
        [NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-text-entry-digit-grouping-value"];
    BOOL currencyValue =
        [NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-text-entry-currency-value"];
    BOOL submitClears =
        [NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-text-entry-submit-clears"];
    BOOL autoSubmitClears =
        [NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-text-entry-auto-submit-and-clear"];
    BOOL maskedValue =
        [NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-text-entry-masked-value"];
    // A native secure field, which iOS clears on the first delete after it takes focus.
    BOOL secureEntry =
        [NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-text-entry-secure-entry"];
    BOOL bulletPlaceholder =
        [NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-text-entry-bullet-placeholder"];
    BOOL refusesFirstFocus =
        [NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-text-entry-refuses-first-focus"];
    BOOL countsValueReads =
        [NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-text-entry-counts-value-reads"];
    BOOL witnessesReplacement =
        [NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-text-entry-witness"];
    UITextField *textField;
    AgentDeviceSecureEntryField *secureField = nil;
    if (digitCountValue) {
      textField = [[AgentDeviceDigitCountTextField alloc] init];
    } else if (digitGroupingValue) {
      textField = [[AgentDeviceDigitGroupingTextField alloc] init];
    } else if (currencyValue) {
      textField = [[AgentDeviceCurrencyTextField alloc] init];
      textField.text = @"$0.00";
    } else if (submitClears) {
      textField = [[AgentDeviceSubmitClearingTextField alloc] init];
    } else if (maskedValue) {
      textField = [[AgentDeviceMaskedTextField alloc] init];
    } else if (secureEntry) {
      secureField = [[AgentDeviceSecureEntryField alloc] init];
      secureField.secureTextEntry = YES;
      secureField.reportsPlaceholderAsValue = bulletPlaceholder;
      secureField.refusesFirstFocus = refusesFirstFocus;
      textField = secureField;
    } else if (witnessesReplacement) {
      textField = [[AgentDeviceTextEntryWitnessField alloc] init];
    } else if (countsValueReads) {
      textField = [[AgentDeviceValueReadCountingTextField alloc] init];
    } else {
      textField = [[UITextField alloc] init];
    }
    if (digitGroupingValue || currencyValue || submitClears) {
      textField.delegate = (id<UITextFieldDelegate>)textField;
    }
    if (![NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-text-entry-unnamed-input"]) {
      textField.accessibilityIdentifier = @"agent-device-hardware-keyboard-input";
    }
    if (autoSubmitClears &&
        [NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-text-entry-prefilled-code"]) {
      textField.text = @"12";
      textField.placeholder = @"12345";
    }
    if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-text-entry-long-prefill"]) {
      // Longer than one clear burst and far wider than the field, so its end is scrolled out of view.
      textField.text = [@"" stringByPaddingToLength:300 withString:@"stale long value " startingAtIndex:0];
    }
    textField.borderStyle = UITextBorderStyleRoundedRect;
    // An empty input view keeps the software keyboard down, which is the hardware-keyboard responder
    // these routes are addressed to. `--agent-device-text-entry-soft-keyboard` leaves the real input
    // view in place, so a lane test can reach the branch that requires a visible keyboard.
    if (![NSProcessInfo.processInfo.arguments
           containsObject:@"--agent-device-text-entry-soft-keyboard"]) {
      textField.inputView = [[UIView alloc] initWithFrame:CGRectMake(0, 0, 1, 1)];
    }
    [textField addTarget:self
                  action:@selector(agentDeviceTextEntryDidChange:)
        forControlEvents:UIControlEventEditingChanged];
    textField.translatesAutoresizingMaskIntoConstraints = NO;
    [self.view addSubview:textField];
    self.textEntryField = textField;
    self.textEntryFieldTop = [textField.topAnchor constraintEqualToAnchor:label.bottomAnchor
                                                                 constant:AgentDeviceTextEntryFieldTopInset];
    [NSLayoutConstraint activateConstraints:@[
      [textField.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
      self.textEntryFieldTop,
      [textField.widthAnchor constraintEqualToConstant:240],
      [textField.heightAnchor constraintEqualToConstant:AgentDeviceTextEntryFieldHeight],
    ]];
    // `-agent-device-text-entry-extra-fields <n>` stacks n more text fields under the field.
    NSInteger extraFields = [NSUserDefaults.standardUserDefaults integerForKey:@"agent-device-text-entry-extra-fields"];
    for (NSInteger index = 1; index <= extraFields; index += 1) {
      UITextField *extra = [[UITextField alloc] init];
      extra.accessibilityIdentifier = [NSString stringWithFormat:@"agent-device-extra-input-%ld", (long)index];
      extra.borderStyle = UITextBorderStyleRoundedRect;
      extra.translatesAutoresizingMaskIntoConstraints = NO;
      [self.view addSubview:extra];
      [NSLayoutConstraint activateConstraints:@[
        [extra.centerXAnchor constraintEqualToAnchor:textField.centerXAnchor],
        [extra.widthAnchor constraintEqualToAnchor:textField.widthAnchor],
        [extra.topAnchor constraintEqualToAnchor:textField.bottomAnchor constant:12 + (index - 1) * 48],
        [extra.heightAnchor constraintEqualToConstant:36],
      ]];
    }
    if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-insert-text-view-on-focus"]) {
      __weak UIView *container = self.view;
      [textField addAction:[UIAction actionWithHandler:^(__kindof UIAction *action) {
        UITextView *inserted = [[UITextView alloc] initWithFrame:CGRectMake(10, 64, 130, 44)];
        inserted.accessibilityIdentifier = @"inserted-text-view";
        [container insertSubview:inserted atIndex:0];
      }] forControlEvents:UIControlEventEditingDidBegin];
    }
    if (countsValueReads || witnessesReplacement) {
      AgentDeviceValueReadCountLabel *valueReads = [[AgentDeviceValueReadCountLabel alloc] init];
      valueReads.countedField = textField;
      valueReads.accessibilityIdentifier = @"agent-device-text-entry-value-reads";
      valueReads.text = @"value reads";
      valueReads.translatesAutoresizingMaskIntoConstraints = NO;
      [self.view addSubview:valueReads];
      [NSLayoutConstraint activateConstraints:@[
        [valueReads.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
        [valueReads.topAnchor constraintEqualToAnchor:textField.bottomAnchor constant:12],
      ]];
    }
    if (currencyValue || submitClears || autoSubmitClears) {
      UILabel *entryStatus = [[UILabel alloc] init];
      entryStatus.accessibilityIdentifier = @"agent-device-text-entry-events";
      entryStatus.text = @"0";
      entryStatus.translatesAutoresizingMaskIntoConstraints = NO;
      [self.view addSubview:entryStatus];
      [NSLayoutConstraint activateConstraints:@[
        [entryStatus.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
        [entryStatus.topAnchor constraintEqualToAnchor:textField.bottomAnchor constant:12],
      ]];
      if (currencyValue) {
        ((AgentDeviceCurrencyTextField *)textField).entryStatus = entryStatus;
      } else if (submitClears) {
        ((AgentDeviceSubmitClearingTextField *)textField).entryStatus = entryStatus;
      } else {
        self.textEntrySubmitStatus = entryStatus;
      }
    }
    if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-text-entry-tap-witness"]) {
      // A control that is not a text input, sitting below the field. Its press count is the only
      // witness a test has that a coordinate gesture reached this screen: a refusal that dispatched
      // its focus tap here would move the counter, and one that refused first would not.
      UIButton *witness = [UIButton buttonWithType:UIButtonTypeSystem];
      witness.accessibilityIdentifier = @"agent-device-tap-witness";
      [witness setTitle:@"Tap witness" forState:UIControlStateNormal];
      witness.translatesAutoresizingMaskIntoConstraints = NO;
      [witness addTarget:self
                  action:@selector(agentDeviceTapWitnessDidPress:)
        forControlEvents:UIControlEventTouchUpInside];
      [self.view addSubview:witness];
      self.tapWitnessStatus = [[UILabel alloc] init];
      self.tapWitnessStatus.accessibilityIdentifier = @"agent-device-tap-witness-presses";
      self.tapWitnessStatus.translatesAutoresizingMaskIntoConstraints = NO;
      [self.view addSubview:self.tapWitnessStatus];
      [NSLayoutConstraint activateConstraints:@[
        [witness.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
        [witness.topAnchor constraintEqualToAnchor:textField.bottomAnchor constant:24],
        [witness.widthAnchor constraintEqualToConstant:200],
        [witness.heightAnchor constraintEqualToConstant:AgentDeviceTextEntryFieldHeight],
        [self.tapWitnessStatus.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
        [self.tapWitnessStatus.topAnchor constraintEqualToAnchor:witness.bottomAnchor constant:12],
      ]];
      [self updateTapWitnessStatus];
    }
    if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-text-entry-dense-text-views"]) {
      // A chat screen's shape: one control that is not a text input, over rows of selectable text.
      // React Native's selectable `Text` is a `UITextView`, so each row is a candidate a coordinate
      // tap's text-input lookup has to answer for (#5429).
      UIButton *press = [UIButton buttonWithType:UIButtonTypeSystem];
      press.accessibilityIdentifier = @"agent-device-dense-text-entry-press";
      [press setTitle:@"Send" forState:UIControlStateNormal];
      press.translatesAutoresizingMaskIntoConstraints = NO;
      [self.view addSubview:press];
      [NSLayoutConstraint activateConstraints:@[
        [press.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
        [press.topAnchor constraintEqualToAnchor:textField.bottomAnchor constant:24],
        [press.widthAnchor constraintEqualToConstant:200],
        [press.heightAnchor constraintEqualToConstant:AgentDeviceTextEntryFieldHeight],
      ]];

      UIScrollView *chat = [[UIScrollView alloc] init];
      chat.accessibilityIdentifier = @"agent-device-dense-text-entry-chat";
      chat.translatesAutoresizingMaskIntoConstraints = NO;
      [self.view addSubview:chat];
      UIStackView *rows = [[UIStackView alloc] init];
      rows.axis = UILayoutConstraintAxisVertical;
      rows.translatesAutoresizingMaskIntoConstraints = NO;
      [chat addSubview:rows];
      for (NSUInteger row = 0; row < 60; row++) {
        UITextView *message = [[UITextView alloc] init];
        message.editable = NO;
        message.selectable = YES;
        message.scrollEnabled = NO;
        message.font = [UIFont preferredFontForTextStyle:UIFontTextStyleBody];
        message.text = [NSString stringWithFormat:@"Message %lu: the quick brown fox jumps over the lazy dog", (unsigned long)row];
        message.accessibilityIdentifier = [NSString stringWithFormat:@"agent-device-dense-text-entry-row-%lu", (unsigned long)row];
        [rows addArrangedSubview:message];
        [message.heightAnchor constraintGreaterThanOrEqualToConstant:28].active = YES;
      }
      [NSLayoutConstraint activateConstraints:@[
        [chat.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor],
        [chat.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor],
        [chat.topAnchor constraintEqualToAnchor:press.bottomAnchor constant:8],
        [chat.bottomAnchor constraintEqualToAnchor:self.view.bottomAnchor],
        [rows.leadingAnchor constraintEqualToAnchor:chat.contentLayoutGuide.leadingAnchor],
        [rows.trailingAnchor constraintEqualToAnchor:chat.contentLayoutGuide.trailingAnchor],
        [rows.topAnchor constraintEqualToAnchor:chat.contentLayoutGuide.topAnchor],
        [rows.bottomAnchor constraintEqualToAnchor:chat.contentLayoutGuide.bottomAnchor],
        [rows.widthAnchor constraintEqualToAnchor:chat.frameLayoutGuide.widthAnchor],
      ]];
    }
    if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-text-entry-replace-on-request"]) {
      // Above the title, so the software keyboard never covers it.
      UIButton *replace = [UIButton buttonWithType:UIButtonTypeSystem];
      replace.accessibilityIdentifier = @"agent-device-text-entry-replace";
      [replace setTitle:@"Replace input" forState:UIControlStateNormal];
      replace.translatesAutoresizingMaskIntoConstraints = NO;
      [replace addTarget:self
                  action:@selector(agentDeviceTextEntryReplaceDidPress:)
        forControlEvents:UIControlEventTouchUpInside];
      [self.view addSubview:replace];
      [NSLayoutConstraint activateConstraints:@[
        [replace.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
        [replace.bottomAnchor constraintEqualToAnchor:label.topAnchor constant:-24],
      ]];
    }
    if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-text-entry-unqueryable-on-focus"]) {
      self.textEntryFocusWitness = [[UILabel alloc] init];
      self.textEntryFocusWitness.accessibilityIdentifier = @"agent-device-text-entry-focus";
      self.textEntryFocusWitness.translatesAutoresizingMaskIntoConstraints = NO;
      [self.view addSubview:self.textEntryFocusWitness];
      [NSLayoutConstraint activateConstraints:@[
        [self.textEntryFocusWitness.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
        [self.textEntryFocusWitness.topAnchor constraintEqualToAnchor:textField.bottomAnchor constant:24],
      ]];
      [textField addTarget:self
                    action:@selector(agentDeviceTextEntryBecomesUnqueryable:)
          forControlEvents:UIControlEventEditingDidBegin];
    }
    if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-text-entry-moves-on-input"]) {
      [textField addTarget:self
                    action:@selector(agentDeviceTextEntryMovesOnInput:)
          forControlEvents:UIControlEventEditingChanged];
    }
    if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-text-entry-moves-on-focus"]) {
      textField.text = @"stale";
      [textField addTarget:self
                    action:@selector(agentDeviceTextEntryDidBeginEditing:)
          forControlEvents:UIControlEventEditingDidBegin];
      UITextField *neighbour = [[UITextField alloc] init];
      neighbour.accessibilityIdentifier = @"agent-device-text-entry-neighbour";
      neighbour.borderStyle = UITextBorderStyleRoundedRect;
      neighbour.text = @"neighbour";
      neighbour.translatesAutoresizingMaskIntoConstraints = NO;
      [self.view addSubview:neighbour];
      [NSLayoutConstraint activateConstraints:@[
        [neighbour.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
        [neighbour.topAnchor constraintEqualToAnchor:textField.bottomAnchor
                                            constant:AgentDeviceTextEntryNeighbourGap],
        [neighbour.widthAnchor constraintEqualToConstant:240],
        [neighbour.heightAnchor constraintEqualToConstant:AgentDeviceTextEntryFieldHeight],
      ]];
    }
    if (maskedValue || secureEntry) {
      if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-text-entry-prefilled"]) {
        textField.text = @"stale-secret";
      }
      // While empty, the field then reads the same as one holding eight characters.
      if (bulletPlaceholder) {
        textField.placeholder = @"\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022";
      }
      // The show/hide toggle sits over the field's right edge, where the runner's caret edge-tap
      // lands. Counting its presses tells the test whether a repair reached for the field again.
      UIButton *toggle = [UIButton buttonWithType:UIButtonTypeSystem];
      toggle.accessibilityLabel = @"Show password";
      toggle.translatesAutoresizingMaskIntoConstraints = NO;
      [toggle addTarget:self
                 action:@selector(agentDeviceMaskedToggleDidPress:)
       forControlEvents:UIControlEventTouchUpInside];
      [self.view addSubview:toggle];
      self.maskedToggleStatus = [[UILabel alloc] init];
      self.maskedToggleStatus.accessibilityIdentifier = @"agent-device-masked-toggle-presses";
      self.maskedToggleStatus.translatesAutoresizingMaskIntoConstraints = NO;
      [self.view addSubview:self.maskedToggleStatus];
      [NSLayoutConstraint activateConstraints:@[
        [toggle.trailingAnchor constraintEqualToAnchor:textField.trailingAnchor],
        [toggle.topAnchor constraintEqualToAnchor:textField.topAnchor],
        [toggle.bottomAnchor constraintEqualToAnchor:textField.bottomAnchor],
        [toggle.widthAnchor constraintEqualToConstant:48],
        [self.maskedToggleStatus.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
        [self.maskedToggleStatus.topAnchor constraintEqualToAnchor:textField.bottomAnchor constant:12],
      ]];
      self.maskedDeliveryStatus = [[UILabel alloc] init];
      self.maskedDeliveryStatus.accessibilityIdentifier = @"agent-device-masked-delivery";
      self.maskedDeliveryStatus.text = @"pending";
      self.maskedDeliveryStatus.translatesAutoresizingMaskIntoConstraints = NO;
      [self.view addSubview:self.maskedDeliveryStatus];
      [NSLayoutConstraint activateConstraints:@[
        [self.maskedDeliveryStatus.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
        [self.maskedDeliveryStatus.topAnchor constraintEqualToAnchor:self.maskedToggleStatus.bottomAnchor constant:8],
      ]];
      // The text's length, which a mask hides: an empty field can show as many bullets as a full one.
      self.maskedTextLengthStatus = [[UILabel alloc] init];
      self.maskedTextLengthStatus.accessibilityIdentifier = @"agent-device-masked-text-length";
      self.maskedTextLengthStatus.text = [NSString stringWithFormat:@"length=%lu", (unsigned long)textField.text.length];
      self.maskedTextLengthStatus.translatesAutoresizingMaskIntoConstraints = NO;
      [self.view addSubview:self.maskedTextLengthStatus];
      [NSLayoutConstraint activateConstraints:@[
        [self.maskedTextLengthStatus.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
        [self.maskedTextLengthStatus.topAnchor constraintEqualToAnchor:self.maskedDeliveryStatus.bottomAnchor constant:8],
      ]];
      if (secureField) {
        UILabel *counts = [[UILabel alloc] init];
        counts.accessibilityIdentifier = @"agent-device-secure-entry-counts";
        counts.text = @"deletes=0 taps=0";
        counts.translatesAutoresizingMaskIntoConstraints = NO;
        [self.view addSubview:counts];
        [NSLayoutConstraint activateConstraints:@[
          [counts.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
          [counts.topAnchor constraintEqualToAnchor:self.maskedTextLengthStatus.bottomAnchor constant:8],
        ]];
        secureField.countLabel = counts;
      }
      [self updateMaskedToggleStatus];
    }
    if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-text-entry-app-owned-value"]) {
      self.textEntryAcknowledgeWindowSeconds = AgentDeviceTextEntryAcknowledgeWindow();
      // Reports how many edits this app rendered and how many writes it had to make because a
      // character overtook one, so a lane test can tell a burst the app kept up with from an inert
      // fixture. Counts only: no field content crosses into the test.
      self.textEntryWriteBackStatus = [[UILabel alloc] init];
      self.textEntryWriteBackStatus.accessibilityIdentifier = @"agent-device-text-entry-write-backs";
      self.textEntryWriteBackStatus.translatesAutoresizingMaskIntoConstraints = NO;
      [self.view addSubview:self.textEntryWriteBackStatus];
      [NSLayoutConstraint activateConstraints:@[
        [self.textEntryWriteBackStatus.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
        [self.textEntryWriteBackStatus.topAnchor constraintEqualToAnchor:textField.bottomAnchor constant:12],
      ]];
      [self updateTextEntryWriteBackStatus];
    }
    if (digitCountValue) {
      // The slots an OTP screen renders next to its input: the digits the field really holds.
      self.textEntryDigitSlots = [[UILabel alloc] init];
      self.textEntryDigitSlots.accessibilityIdentifier = @"agent-device-text-entry-digit-slots";
      self.textEntryDigitSlots.translatesAutoresizingMaskIntoConstraints = NO;
      [self.view addSubview:self.textEntryDigitSlots];
      [NSLayoutConstraint activateConstraints:@[
        [self.textEntryDigitSlots.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
        [self.textEntryDigitSlots.topAnchor constraintEqualToAnchor:textField.bottomAnchor constant:12],
      ]];
    }
  }

  // A sheet over a form, which leaves the form's field in the accessibility tree. The field the sheet
  // covers is smaller than the sheet's field and shares its center, so a fill's point names both, and
  // ordering by size alone picks the covered one. The sheet's second field raises the keyboard without
  // touching either of them, and holds text that keystrokes sent to the wrong responder would change.
  if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-text-entry-overlapping-sheet"]) {
    UITextField *background = AgentDeviceOverlappingSheetField(@"agent-device-overlap-background-input", @"background");
    UITextField *foreground = AgentDeviceOverlappingSheetField(@"agent-device-overlap-foreground-input", @"stale");
    UITextField *neighbour = AgentDeviceOverlappingSheetField(@"agent-device-overlap-sheet-neighbour", @"neighbour");
    if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-text-entry-overlapping-sheet-refuses-focus"]) {
      foreground.delegate = self;
    }
    UIView *sheet = [[UIView alloc] init];
    sheet.backgroundColor = UIColor.systemBackgroundColor;
    sheet.translatesAutoresizingMaskIntoConstraints = NO;
    [self.view addSubview:background];
    [self.view addSubview:sheet];
    [sheet addSubview:foreground];
    [sheet addSubview:neighbour];
    [NSLayoutConstraint activateConstraints:@[
      [background.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
      [background.bottomAnchor constraintEqualToAnchor:label.topAnchor constant:-96],
      [background.widthAnchor constraintEqualToConstant:240],
      [background.heightAnchor constraintEqualToConstant:34],
      [sheet.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor],
      [sheet.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor],
      [sheet.topAnchor constraintEqualToAnchor:background.topAnchor constant:-40],
      [sheet.bottomAnchor constraintEqualToAnchor:self.view.bottomAnchor],
      [foreground.centerXAnchor constraintEqualToAnchor:background.centerXAnchor],
      [foreground.centerYAnchor constraintEqualToAnchor:background.centerYAnchor],
      [foreground.widthAnchor constraintEqualToConstant:300],
      [foreground.heightAnchor constraintEqualToConstant:AgentDeviceTextEntryFieldHeight],
      [neighbour.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
      [neighbour.topAnchor constraintEqualToAnchor:foreground.bottomAnchor constant:AgentDeviceTextEntryNeighbourGap],
      [neighbour.widthAnchor constraintEqualToConstant:300],
      [neighbour.heightAnchor constraintEqualToConstant:AgentDeviceTextEntryFieldHeight],
    ]];
  }

  // A popover's field over part of a smaller form field, leaving that field's center exposed: XCTest
  // reports both hittable, and a point in the overlap lies on both.
  if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-text-entry-overlapping-popover"]) {
    UITextField *partlyCovered = AgentDeviceOverlappingSheetField(@"agent-device-popover-partly-covered-input", @"background");
    UITextField *popoverField = AgentDeviceOverlappingSheetField(@"agent-device-popover-input", @"stale");
    [self.view addSubview:partlyCovered];
    [self.view addSubview:popoverField];
    [NSLayoutConstraint activateConstraints:@[
      [partlyCovered.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
      [partlyCovered.bottomAnchor constraintEqualToAnchor:label.topAnchor constant:-96],
      [partlyCovered.widthAnchor constraintEqualToConstant:160],
      [partlyCovered.heightAnchor constraintEqualToConstant:34],
      [popoverField.leadingAnchor constraintEqualToAnchor:partlyCovered.centerXAnchor constant:10],
      [popoverField.centerYAnchor constraintEqualToAnchor:partlyCovered.centerYAnchor],
      [popoverField.widthAnchor constraintEqualToConstant:180],
      [popoverField.heightAnchor constraintEqualToConstant:AgentDeviceTextEntryFieldHeight],
    ]];
    // A hint label over the whole popover field, as a custom placeholder can be: a label takes no
    // touches, so a tap there still reaches the popover field, but XCTest's hit test meets the label at
    // every point it tries on that field (its center, its corners, just past its edges), so only the
    // field under the popover reads hittable. A plain view would not do: it is no accessibility
    // element, and that hit test looks through it. The popover field also takes focus late (see its
    // delegate above).
    if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-text-entry-overlapping-popover-covered-late-focus"]) {
      popoverField.delegate = self;
      UILabel *hint = [[UILabel alloc] init];
      hint.text = @"hint";
      hint.translatesAutoresizingMaskIntoConstraints = NO;
      [self.view addSubview:hint];
      [NSLayoutConstraint activateConstraints:@[
        [hint.leadingAnchor constraintEqualToAnchor:popoverField.leadingAnchor constant:-4],
        [hint.trailingAnchor constraintEqualToAnchor:popoverField.trailingAnchor constant:4],
        [hint.topAnchor constraintEqualToAnchor:popoverField.topAnchor constant:-4],
        [hint.bottomAnchor constraintEqualToAnchor:popoverField.bottomAnchor constant:4],
      ]];
    }
  }

  // The shape a SpringBoard confirmation root carries on an older iOS: the window's own title
  // text plus host chrome whose accessibility label is not copy (the Home Screen page readout),
  // placed first so a walk over every descendant reads it before the title.
  if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-alert-title-page-chrome"]) {
    label.isAccessibilityElement = NO;
    UIView *pageChrome = [[UIView alloc] initWithFrame:CGRectMake(140, 300, 100, 20)];
    pageChrome.isAccessibilityElement = YES;
    pageChrome.accessibilityLabel = @"0 pages";
    [self.view addSubview:pageChrome];
    UILabel *popupTitle = [[UILabel alloc] initWithFrame:CGRectMake(80, 340, 240, 24)];
    popupTitle.text = @"Relaunch to continue";
    popupTitle.accessibilityIdentifier = @"agent-device-alert-title";
    [self.view addSubview:popupTitle];
  }

  if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-crowded-screen"]) {
    for (NSUInteger row = 0; row < 500; row++) {
      UILabel *rowLabel = [[UILabel alloc] initWithFrame:CGRectMake(0, 60 + (row % 30) * 24, 400, 16)];
      rowLabel.text = [NSString stringWithFormat:@"Crowded row %lu", (unsigned long)row];
      rowLabel.accessibilityIdentifier = [NSString stringWithFormat:@"agent-device-crowded-row-%lu", (unsigned long)row];
      [self.view addSubview:rowLabel];
    }
  }

  // Overlapping sibling buttons must not become children of an ordinary slider.
  if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-wide-slider"]) {
    UISlider *slider = [[UISlider alloc] initWithFrame:CGRectMake(20, 20, 360, 31)];
    slider.accessibilityLabel = @"Volume";
    [self.view addSubview:slider];
    NSArray<NSString *> *titles = @[ @"Left", @"Right" ];
    for (NSUInteger i = 0; i < titles.count; i++) {
      UIButton *button = [UIButton buttonWithType:UIButtonTypeSystem];
      [button setTitle:titles[i] forState:UIControlStateNormal];
      button.frame = CGRectMake(30 + i * 170, 20, 100, 30);
      [self.view addSubview:button];
    }
  }

  // A real picker wheel: UIKit reports each wheel of a UIPickerView as its own element type, which
  // is the node #4657 saw named `Element(39)` by one producer and `PickerWheel` by the other.
  if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-picker-wheel"]) {
    UIPickerView *picker = [[UIPickerView alloc] initWithFrame:CGRectMake(0, 300, 390, 216)];
    picker.dataSource = self;
    picker.delegate = self;
    picker.accessibilityIdentifier = @"agent-device-picker-wheel";
    [self.view addSubview:picker];
  }

  if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-collapsed-tab-bar"]) {
    UITabBar *tabBar = [[UITabBar alloc] initWithFrame:CGRectMake(20, 20, 360, 60)];
    tabBar.items = @[
      [[UITabBarItem alloc] initWithTitle:@"First tab" image:nil tag:0],
      [[UITabBarItem alloc] initWithTitle:@"Second tab" image:nil tag:1],
    ];
    tabBar.isAccessibilityElement = YES;
    tabBar.accessibilityLabel = @"Collapsed tabs";
    [self.view addSubview:tabBar];
  }

  BOOL markedButton = [NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-dismiss-popup"];
  if (markedButton || [NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-dismiss-popup-window"]) {
    UIButton *dismissRegion = [UIButton buttonWithType:UIButtonTypeSystem];
    dismissRegion.accessibilityIdentifier = markedButton ? @" Dismiss Popup " : @"agent-device-close-popover";
    [dismissRegion setTitle:@"Close popover" forState:UIControlStateNormal];
    dismissRegion.frame = CGRectMake(40, 40, 200, 44);
    [self.view addSubview:dismissRegion];
  }

  if ([NSProcessInfo.processInfo.arguments containsObject:@"--agent-device-selector-read-regression"]) {
    NSString *const duplicateIdentifier = @"agent-device-selector-read-duplicate";

    UIButton *visibleButton = [UIButton buttonWithType:UIButtonTypeSystem];
    visibleButton.accessibilityIdentifier = duplicateIdentifier;
    [visibleButton setTitle:@"Readable target" forState:UIControlStateNormal];
    visibleButton.translatesAutoresizingMaskIntoConstraints = NO;
    [self.view addSubview:visibleButton];

    UILabel *offscreenLabel = [[UILabel alloc] initWithFrame:CGRectMake(-200, -200, 100, 40)];
    offscreenLabel.accessibilityIdentifier = duplicateIdentifier;
    offscreenLabel.text = @"Decorative duplicate";
    [self.view addSubview:offscreenLabel];

    [NSLayoutConstraint activateConstraints:@[
      [visibleButton.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
      [visibleButton.topAnchor constraintEqualToAnchor:label.bottomAnchor constant:24],
    ]];
  }
}

@end

#endif
