#import <Foundation/Foundation.h>
#import <objc/message.h>
#import <objc/runtime.h>
#import <execinfo.h>
#import <unistd.h>
#import "RunnerSimulatorContact.h"
#define SAY(...) dprintf(2, __VA_ARGS__)
static double nowMs(void) { return mach_absolute_time() / 24000.0; }
static void leaving(void) { void *b[40]; int n = backtrace(b, 40); SAY("exiting\n"); backtrace_symbols_fd(b, n, 2); }
@interface Watcher : NSObject @end
@implementation Watcher
- (void)observeTouchEventDeliveryDidOccur:(id)o { SAY("%.2f OCCUR %s\n", nowMs(), [[o description] UTF8String]); }
- (BOOL)respondsToSelector:(SEL)s { BOOL y = [super respondsToSelector:s]; if (!y) SAY("asked for %s\n", sel_getName(s)); return y; }
@end
int main(void) { @autoreleasepool {
  atexit(leaving);
  dlopen("/System/Library/PrivateFrameworks/BackBoardServices.framework/BackBoardServices", RTLD_NOW);
  dlopen("/System/Library/Frameworks/QuartzCore.framework/QuartzCore", RTLD_NOW);
  RunnerHIDFunctions f = {0}; NSString *failure = RunnerResolveHIDFunctions(&f), *selection = nil; uint64_t sender = 0;
  CFTypeRef client = f.createClient(NULL);
  id display = ((id (*)(id, SEL))objc_msgSend)(objc_getClass("CADisplay"), sel_registerName("mainDisplay"));
  failure = failure ?: RunnerSelectTouchscreenSender(&f, client, ((id (*)(id, SEL))objc_msgSend)(display, sel_registerName("uniqueId")), 1, &sender, &selection);
  SAY("sender %llu %s\n", sender, failure ? failure.UTF8String : "ok");
  id service = ((id (*)(id, SEL))objc_msgSend)(objc_getClass("BKSTouchDeliveryObservationService"), sel_registerName("sharedInstance"));
  Watcher *watcher = [Watcher new];
  @try { ((void (*)(id, SEL, id, id))objc_msgSend)(service, sel_registerName("addObserver:forOccurrenceKinds:"), watcher, @[@0, @1, @2, @3, @4, @5]); }
  @catch (NSException *e) { SAY("raised %s\n", e.reason.UTF8String); }
  SAY("observing\n"); usleep(300000);
  for (int i = 0; i < 2; i++) {
    SAY("%.2f down\n", nowMs()); RunnerDispatchAndRelease(&f, client, RunnerCreateFrame(&f, sender, CGPointMake(0.5, 0.6), 7, true)); usleep(50000);
    SAY("%.2f up\n", nowMs()); RunnerDispatchAndRelease(&f, client, RunnerCreateFrame(&f, sender, CGPointMake(0.5, 0.6), 3, false)); usleep(300000);
  }
} return 0; }
