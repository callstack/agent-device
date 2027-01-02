// Exercise the real grant protocol, observer and perform loop. Replace only the
// simulator objects and hand encoding so a macOS host can record the event masks.
@interface TestPanel : NSObject
@end
@implementation TestPanel
+ (id)mainDisplay { return self; }
+ (NSArray *)displays { return @[self]; }
+ (long)displayType { return 0; }
+ (NSString *)uniqueId { return @"panel"; }
+ (NSString *)currentOrientation { return @"rot0"; }
+ (void)update {}
@end

static CFTypeRef panelClient(CFAllocatorRef allocator) {
  (void)allocator;
  return CFBridgingRetain(@[@{@"PrimaryUsagePage": @13, @"PrimaryUsage": @4, @"registryID": @27,
                            @"Transport": @"CoreDevice", @"displayUUID": @"panel"}]);
}

static void stamp(RunnerHIDEventRef event, uint64_t timestamp) {
  (void)event, (void)timestamp;
}

typedef enum { ChangedPanel, StaleReceiver, NoGrant, StopAfterDown, WrongDown, WrongLift, Delivered } Scenario;
static Scenario scenario;
static int peer;
static NSMutableString *events;

static void expectMark(char mark) {
  char byte;
  assert(recv(peer, &byte, 1, MSG_DONTWAIT) == 1 && byte == mark);
}

static void recordDispatch(CFTypeRef client, RunnerHIDEventRef event) {
  (void)client;
  uint32_t mask = [(__bridge NSNumber *)event unsignedIntValue];
  uint32_t boundary = RunnerDigitizerRange | RunnerDigitizerTouch;
  if (mask == (boundary | RunnerDigitizerCancel)) {
    [events appendString:@"C"];
    return;
  }
  BOOL down = mask == (boundary | RunnerDigitizerPosition);
  assert(down || mask == boundary);
  if (down) expectMark('D');
  [events appendString:down ? @"D" : @"U"];
  if (down && scenario == StopAfterDown) {
    atomic_store(&shared.stop, true);
    return;
  }
  Occurrence *receipt = [Occurrence new];
  receipt.pid = (down ? scenario == WrongDown : scenario == WrongLift) ? 13 : 42;
  receipt.kind = down ? 1 : 2;
  receipt.touchIdentifier = 90;
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
    @synchronized (observer) {
      [observer touchDeliveryDidObserveOccurrence:receipt];
    }
  });
}

static void checkContact(Scenario test, NSString *order, NSString *delivery, NSString *reason) {
  scenario = test;
  events = [NSMutableString string];
  shared = (Shared){.fingers = 1};
  atomic_store(&shared.expected, 42);
  atomic_store(&finished, false);
  touchscreen = test == ChangedPanel ? 28 : 27;
  if (test != ChangedPanel) {
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
      char byte;
      assert(read(peer, &byte, 1) == 1 && byte == '?');
      assert(write(peer, test == NoGrant ? "N" : "G", 1) == 1);
    });
  }
  ContactFrame points[] = {{0, 1, {{10, 20}}}, {20, 1, {{10, 20}}}};
  CFTypeRef client = panelClient(kCFAllocatorDefault);
  Outcome result = perform(client, points, 2, CGSizeMake(390, 844), @"rot0", test == StaleReceiver ? nowMs() - 1 : 0, NO);
  @synchronized (observer) { atomic_store(&shared.observing, false); }
  stopWatchers(result);
  CFRelease(client);
  if (watchers) assert(!dispatch_group_wait(watchers, DISPATCH_TIME_FOREVER));
  assert([events isEqual:order]);
  assert([result.delivery isEqual:delivery]);
  assert(reason ? [result.failure.reason isEqual:reason] : !result.failure.reason);
  if (order.length) expectMark('E');
  char extra;
  assert(recv(peer, &extra, 1, MSG_DONTWAIT) == -1 && errno == EAGAIN);
}

static void checkDeadSender(void) {
  events = [NSMutableString string];
  signal(SIGPIPE, SIG_IGN);
  Sender worker = {.link = kLink};
  char *args[] = {"/usr/bin/true", NULL};
  char *env[] = {NULL};
  assert(!posix_spawn(&worker.pid, args[0], NULL, NULL, args, env));
  BOOL ready = YES;
  NSDictionary *tap = @{@"points": @[@[@0,@10,@20],@[@20,@10,@20]], @"expectedPid": @42};
  NSData *line = [NSJSONSerialization dataWithJSONObject:tap options:0 error:NULL];
  NSData *result = superviseContact(line, CGSizeMake(390, 844), &worker, &ready);
  NSDictionary *report = [NSJSONSerialization JSONObjectWithData:result options:0 error:NULL];
  assert([report[@"reason"] isEqual:@"sender-died"] && [report[@"delivery"] isEqual:@"none"]);
  assert(!events.length && !ready && !worker.pid);
}

static void verifyDispatch(void) {
  int pair[2];
  assert(socketpair(AF_UNIX, SOCK_STREAM, 0, pair) == 0);
  assert(dup2(pair[0], kLink) == kLink);
  if (pair[0] != kLink) close(pair[0]);
  struct timeval timeout = {.tv_sec = 1};
  assert(!setsockopt(kLink, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof timeout));
  peer = pair[1];
  supervisor = getppid();
  hid.copyServiceProperty = property;
  hid.getServiceRegistryID = registryID;
  hid.copyServices = copyServices;
  hid.createClient = panelClient;
  hid.setTimeStamp = stamp;
  hid.dispatchEvent = recordDispatch;
  reportsTouchDown = YES;
  observer = [DeliveryObserver new];
  checkContact(StaleReceiver, @"", @"none", @"receiver-expired");
  checkContact(NoGrant, @"", @"none", @"stopped");
  checkContact(StopAfterDown, @"DC", @"cancelled", @"stopped");
  checkContact(WrongDown, @"DC", @"cancelled", @"wrong-receiver");
  checkContact(WrongLift, @"DU", @"unconfirmed", @"wrong-receiver");
  checkContact(Delivered, @"DU", @"complete", nil);
  checkContact(ChangedPanel, @"", @"none", @"unavailable");
  close(peer);
  checkDeadSender();
  shared = (Shared){0};
  atomic_store(&finished, false);
}
