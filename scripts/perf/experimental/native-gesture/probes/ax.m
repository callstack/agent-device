// Guest probe 2: a monitor client that sees dispatched touches, and AX answer times. Sends no touch unless argv[1] is "tap".
#import <Foundation/Foundation.h>
#import <dlfcn.h>
#import <mach/mach_time.h>
#import <objc/message.h>
#import <objc/runtime.h>
#import "RunnerSimulatorContact.h"

static double nowMs(void) { return clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1e6; }
static uint32_t (*eventType)(CFTypeRef);
static uint64_t (*eventSender)(CFTypeRef);
static void seen(void *target, void *refcon, void *service, CFTypeRef event) {
  printf("monitor saw type=%u sender=%llu at %.2f\n", eventType(event), eventSender(event), nowMs());
}

int main(int argc, char **argv) {
  @autoreleasepool {
    setvbuf(stdout, NULL, _IOLBF, 0);
    RunnerHIDFunctions f = {0};
    if (RunnerResolveHIDFunctions(&f)) return 1;
    void *iokit = dlopen("/System/Library/Frameworks/IOKit.framework/IOKit", RTLD_NOW);
    eventType = dlsym(iokit, "IOHIDEventGetType");
    eventSender = dlsym(iokit, "IOHIDEventGetSenderID");
    CFTypeRef (*createTyped)(CFAllocatorRef, int, CFDictionaryRef) = dlsym(iokit, "IOHIDEventSystemClientCreateWithType");
    void (*schedule)(CFTypeRef, CFRunLoopRef, CFStringRef) = dlsym(iokit, "IOHIDEventSystemClientScheduleWithRunLoop");
    void (*registerCallback)(CFTypeRef, void *, void *, void *) = dlsym(iokit, "IOHIDEventSystemClientRegisterEventCallback");
    int type = argc > 2 ? atoi(argv[2]) : 1;
    CFTypeRef monitor = createTyped(kCFAllocatorDefault, type, NULL);
    printf("typed client %d = %p\n", type, (void *)monitor);
    if (monitor) { registerCallback(monitor, (void *)seen, NULL, NULL); schedule(monitor, CFRunLoopGetCurrent(), kCFRunLoopDefaultMode); }

    double t = nowMs();
    dlopen("/System/Library/PrivateFrameworks/AXRuntime.framework/AXRuntime", RTLD_NOW);
    printf("AXRuntime loaded in %.1f ms\n", nowMs() - t);
    const char *names[] = {"AXUIElementCreateAppElementWithPid", "AXUIElementCreateApplication", "_AXUIElementCreateAppElementWithPid",
      "AXUIElementCopyAttributeValue", "AXUIElementSetMessagingTimeout", "AXUIElementCreateSystemWide", "AXUIElementGetPid"};
    for (int i = 0; i < 7; i++) printf("%s %s\n", names[i], dlsym(RTLD_DEFAULT, names[i]) ? "yes" : "no");
    for (int i = 0; i < 3; i++) {
      t = nowMs();
      id app = ((id (*)(id, SEL))objc_msgSend)(NSClassFromString(@"AXElement"), NSSelectorFromString(@"primaryApp"));
      int pid = app ? ((int (*)(id, SEL))objc_msgSend)(app, NSSelectorFromString(@"pid")) : -1;
      printf("primaryApp pid=%d in %.1f ms\n", pid, nowMs() - t);
      if (i == 2 && app) {
        id ui = ((id (*)(id, SEL))objc_msgSend)(app, NSSelectorFromString(@"uiElement"));
        SEL raw = NSSelectorFromString(@"axElement");
        printf("uiElement class %s axElement %d\n", class_getName([ui class]), [ui respondsToSelector:raw]);
        const void *element = [ui respondsToSelector:raw] ? ((const void *(*)(id, SEL))objc_msgSend)(ui, raw) : NULL;
        int (*copy)(const void *, long, CFTypeRef *) = dlsym(RTLD_DEFAULT, "AXUIElementCopyAttributeValue");
        long attributes[] = {5004, 2001, 3003, 3025, 1000};
        for (int a = 0; element && a < 5; a++) for (int k = 0; k < 4; k++) {
          CFTypeRef value = NULL;
          t = nowMs();
          int error = copy(element, attributes[a], &value);
          printf("attribute %ld error=%d %.2f ms %s\n", attributes[a], error, nowMs() - t, value ? class_getName([(__bridge id)value class]) : "nil");
        }
      }
    }
    if (argc > 1 && !strcmp(argv[1], "tap")) {
      CFTypeRef client = f.createClient(kCFAllocatorDefault);
      uint64_t sender = strtoull(argv[3], NULL, 10);
      double x = atof(argv[4]), y = atof(argv[5]);
      CGPoint at = CGPointMake(x, y);
      printf("down at %.2f\n", nowMs());
      RunnerDispatchAndRelease(&f, client, RunnerCreateFrame(&f, sender, at, 7, true));
      CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.05, false);
      printf("up at %.2f\n", nowMs());
      RunnerDispatchAndRelease(&f, client, RunnerCreateFrame(&f, sender, at, 3, false));
      CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.3, false);
    }
  }
  return 0;
}
