#import <UIKit/UIKit.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#import <WebKit/WebKit.h>
#import <UserNotifications/UserNotifications.h>
#import <mach-o/dyld.h>
#import <unistd.h>

static NSFileHandle *trace;
static __weak UITableView *list;
static NSString *scenario;
static BOOL stalled;
static NSArray *images(void) {
    NSMutableArray *names = [NSMutableArray array];
    for(uint32_t i=0;i<_dyld_image_count();i++) {
        const char *path = _dyld_get_image_name(i);
        if (!path) continue;
        NSString *name = [[NSString stringWithUTF8String:path] lastPathComponent];
        if ([name hasPrefix:@"XCT"] || [name hasPrefix:@"XCUI"]) [names addObject:name];
    }
    return names;
}
static void logEvent(NSString *kind, NSDictionary *fields) {
    NSMutableDictionary *event = [fields mutableCopy];
    event[@"event"]=kind;
    event[@"time"]=@(NSProcessInfo.processInfo.systemUptime);
    event[@"pid"]=@(getpid());
    event[@"offset"]=@(list.contentOffset.y);
    NSMutableData *data = [[NSJSONSerialization dataWithJSONObject:event options:0 error:NULL] mutableCopy];
    [data appendBytes:"\n" length:1];
    [trace writeData:data];
}
@interface FlowWindow : UIWindow @end
@implementation FlowWindow
- (void)sendEvent:(UIEvent *)event {
    for(UITouch *touch in event.allTouches) {
        if (touch.phase==UITouchPhaseStationary) continue;
        CGPoint p=[touch locationInView:self];
        BOOL landing = [scenario isEqual:@"landing"] && touch.phase == UITouchPhaseBegan;
        BOOL travel = [scenario isEqual:@"travel"] && touch.phase == UITouchPhaseMoved && p.y < 380;
        if (!stalled && (landing || travel)) {
            stalled = YES;
            logEvent(@"freeze", @{@"scenario":scenario});
            [NSThread sleepForTimeInterval:0.4];
        }
        logEvent(@"touch",@{@"phase":@(touch.phase),@"contacts":@(event.allTouches.count),@"x":@(p.x),@"y":@(p.y),@"timestamp":@(touch.timestamp)});
    }
    [super sendEvent:event];
}
@end
@interface ClickRecorder : NSObject <WKScriptMessageHandler> @end
@implementation ClickRecorder
- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message {
    logEvent([message.body hasPrefix:@"#"] ? @"webHash" : @"webClick", @{@"label":message.body});
}
@end

static WKWebView *webView(CGRect frame) {
    WKWebViewConfiguration *config = [WKWebViewConfiguration new];
    [config.userContentController addScriptMessageHandler:[ClickRecorder new] name:@"click"];
    NSString *source = @"document.addEventListener('click', e => window.webkit.messageHandlers.click.postMessage(e.target.closest('a')?.textContent || e.target.textContent), true); window.addEventListener('hashchange', () => window.webkit.messageHandlers.click.postMessage(location.hash))";
    [config.userContentController addUserScript:[[WKUserScript alloc] initWithSource:source injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES]];
    return [[WKWebView alloc] initWithFrame:frame configuration:config];
}

@interface ViewController : UIViewController <UIDocumentPickerDelegate, UITableViewDelegate, UITableViewDataSource, UITextFieldDelegate, UIGestureRecognizerDelegate>
@property(nonatomic) BOOL presentedModal;
@property(nonatomic,strong) UIScrollView *rail;
@property(nonatomic,strong) UILabel *header;
@property(nonatomic,strong) UITableView *table;
@end
@implementation ViewController
- (void)documentPickerWasCancelled:(UIDocumentPickerViewController *)controller {
    logEvent(@"picker-cancel", @{});
}
- (void)documentPicker:(UIDocumentPickerViewController *)controller didPickDocumentsAtURLs:(NSArray<NSURL *> *)urls {
    logEvent(@"picker-selection", @{@"count":@(urls.count)});
}
- (void)viewDidLoad {
    [super viewDidLoad];
    self.view.backgroundColor=UIColor.systemBackgroundColor;
    self.header=[[UILabel alloc]init];
    self.header.text=@"Select a row";
    self.header.accessibilityIdentifier=@"selection";
    self.header.textAlignment=NSTextAlignmentCenter;
    self.header.font=[UIFont boldSystemFontOfSize:22];
    [self.view addSubview:self.header];
    self.table=[[UITableView alloc]initWithFrame:CGRectZero style:UITableViewStylePlain];
    self.table.delegate=self;
    self.table.dataSource=self;
    self.table.contentInsetAdjustmentBehavior=UIScrollViewContentInsetAdjustmentNever;
    self.table.rowHeight=64;
    self.table.estimatedRowHeight=0;
    self.table.accessibilityIdentifier=@"rows";
    [self.view addSubview:self.table];
    list=self.table;
    if ([scenario hasPrefix:@"web"]) {
        self.table.hidden = YES;
        CGRect area = CGRectInset(self.view.bounds, 0, 130);
        if ([scenario isEqual:@"web-pair"]) {
            area.size.height = 260;
            WKWebView *second = webView(CGRectOffset(area, 0, 300));
            [self.view addSubview:second];
            [second loadHTMLString:@"<meta name=viewport content='width=device-width'><button>Second page</button>" baseURL:nil];
        }
        WKWebView *page = webView(area);
        page.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
        [self.view addSubview:page];
        if ([scenario isEqual:@"web-editor"]) {
            [page loadHTMLString:@"<meta name=viewport content='width=device-width'><style>textarea,div,button{display:block;font:18px sans-serif;margin:12px;width:280px;height:80px}</style>"
                "<textarea id=notes aria-label='Notes'></textarea>"
                "<div id=rich contenteditable role=textbox aria-multiline=true aria-label='Draft'></div>"
                "<button onclick='document.querySelector(&quot;textarea&quot;).focus()'>Focus notes</button>"
                "<script>document.addEventListener('input', ({target:t}) => {const s=t.value??t.innerText;window.webkit.messageHandlers.click.postMessage('edit:'+t.id+':'+s.length+':'+s.split('\\n').length)})</script>" baseURL:nil];
            return;
        }
        if ([scenario isEqual:@"web-text"]) {
            [page loadHTMLString:@"<meta name=viewport content='width=device-width'><style>input,button{display:block;font:20px sans-serif;margin:12px;height:44px}</style>"
                "<input id=name aria-label='Full name' placeholder='Your name'><input id=secret type=password aria-label='Passcode'>"
                "<input id=redirect type=password aria-label='Redirect' onfocus='document.getElementById(&quot;secret&quot;).focus()'>"
                "<button onclick='document.querySelector(&quot;input&quot;).focus()'>Focus name</button>"
                "<script>document.addEventListener('input', ({target:t}) => window.webkit.messageHandlers.click.postMessage('edit:'+t.id+':'+t.value.length))</script>" baseURL:nil];
            return;
        }
        if ([scenario isEqual:@"web-cover"]) {
            UIButton *cover = [UIButton buttonWithType:UIButtonTypeSystem];
            cover.frame = CGRectMake(0, 187, 160, 44);
            [cover setTitle:@"Native cover" forState:UIControlStateNormal];
            [self.view addSubview:cover];
        }
        [page loadHTMLString:@"<meta name=viewport content='width=device-width'><h1>Local page</h1><button onclick='this.textContent=&quot;Confirmed&quot;'>Web choice</button><a href='#details'>Details</a><div style='height:1000px'></div><button id=details>Bottom</button>" baseURL:nil];
    }
    if ([scenario isEqual:@"multi"]) {
        self.table.hidden = YES;
        self.view.multipleTouchEnabled = YES;
        self.header.text = @"Gesture pad";
        UIPanGestureRecognizer *pan = [[UIPanGestureRecognizer alloc] initWithTarget:self action:@selector(recognized:)];
        pan.minimumNumberOfTouches = 2;
        for (UIGestureRecognizer *gesture in @[pan,
              [[UIPinchGestureRecognizer alloc] initWithTarget:self action:@selector(recognized:)],
              [[UIRotationGestureRecognizer alloc] initWithTarget:self action:@selector(recognized:)]]) {
            gesture.delegate = self;
            gesture.cancelsTouchesInView = NO;
            [self.view addGestureRecognizer:gesture];
        }
    }
    if ([scenario isEqual:@"swipe"]) {
        [self.table.panGestureRecognizer addTarget:self action:@selector(recognized:)];
    }
    if ([scenario isEqual:@"refresh"]) {
        UIRefreshControl *control = [UIRefreshControl new];
        [control addTarget:self action:@selector(refresh:) forControlEvents:UIControlEventValueChanged];
        self.table.refreshControl = control;
    }
    if ([scenario isEqual:@"hold"]) {
        [self.table addGestureRecognizer:[[UILongPressGestureRecognizer alloc] initWithTarget:self action:@selector(held:)]];
    }
    if ([scenario hasPrefix:@"rail"]) {
        self.rail = [UIScrollView new];
        self.rail.contentInsetAdjustmentBehavior = UIScrollViewContentInsetAdjustmentNever;
        self.rail.contentSize = CGSizeMake(3000, 100);
        self.rail.delegate = self;
        self.rail.accessibilityIdentifier = @"rail";
        for (NSInteger i = 0; i < 30; i++) {
            UILabel *label = [[UILabel alloc] initWithFrame:CGRectMake(i * 100, 0, 100, 80)];
            label.text = [NSString stringWithFormat:@"Item %ld", (long)i];
            [self.rail addSubview:label];
        }
        [self.view addSubview:self.rail];
        self.rail.contentOffset = CGPointMake(1000, 0);
    }
}
- (BOOL)gestureRecognizer:(UIGestureRecognizer *)gesture shouldRecognizeSimultaneouslyWithGestureRecognizer:(UIGestureRecognizer *)other {
    return [scenario isEqual:@"multi"];
}
- (void)recognized:(UIGestureRecognizer *)gesture {
    logEvent(@"recognized", @{@"kind":NSStringFromClass(gesture.class),
                             @"state":@(gesture.state), @"contacts":@(gesture.numberOfTouches)});
}
- (void)refresh:(UIRefreshControl *)control {
    logEvent(@"refresh", @{});
    self.header.text = @"Refreshed";
    [control endRefreshing];
}
- (void)held:(UILongPressGestureRecognizer *)gesture {
    if (gesture.state != UIGestureRecognizerStateBegan) return;
    NSIndexPath *index = [self.table indexPathForRowAtPoint:[gesture locationInView:self.table]];
    if (index) logEvent(@"held", @{@"row": @(index.row + 1)});
}
- (void)viewDidLayoutSubviews {
    [super viewDidLayoutSubviews];
    CGRect safe=self.view.safeAreaLayoutGuide.layoutFrame;
    self.rail.frame = self.table.frame = CGRectMake(safe.origin.x,safe.origin.y+52,safe.size.width,MAX(0,safe.size.height-52));
    self.header.frame=CGRectMake(safe.origin.x,safe.origin.y,safe.size.width,52);

}
- (void)viewDidAppear:(BOOL)animated {
    [super viewDidAppear:animated];
    if ([scenario isEqual:@"rail-keyboard"] || [scenario isEqual:@"keyboard"] || [scenario hasPrefix:@"type"]) {
        UITextField *field = [[UITextField alloc] initWithFrame:CGRectMake(12, 65, 92, 40)];
        field.accessibilityIdentifier = @"field";
        field.delegate = self;
        field.placeholder = @"Input";
        field.secureTextEntry = [scenario hasPrefix:@"type-secure"];
        if ([scenario hasSuffix:@"-seeded"]) field.text = @"Seed";
        [field addTarget:self action:@selector(edited:) forControlEvents:UIControlEventEditingChanged];
        [self.view addSubview:field];
        if (![scenario hasSuffix:@"-tap"]) [field becomeFirstResponder];
        if ([scenario hasSuffix:@"-placeholder"]) {
            field.placeholder = field.secureTextEntry ? @"••••" : @"Text";
            field.text = @"Text";
            field.selectedTextRange = [field textRangeFromPosition:field.beginningOfDocument toPosition:field.beginningOfDocument];
        }
        if ([scenario isEqual:@"type-selected"]) {
            field.text = @"Replace";
            [field selectAll:nil];
        }
    }
    if ([scenario isEqual:@"notes"]) {
        self.table.hidden = YES;
        UITextView *notes = [[UITextView alloc] initWithFrame:CGRectMake(20, 140, 320, 160)];
        notes.accessibilityIdentifier = @"notes";
        notes.accessibilityLabel = @"Notes";
        notes.font = [UIFont systemFontOfSize:18];
        [self.view addSubview:notes];
    }
    if ([scenario isEqual:@"permission"]) {
        [UNUserNotificationCenter.currentNotificationCenter requestAuthorizationWithOptions:UNAuthorizationOptionAlert completionHandler:^(BOOL granted, NSError *error) {
            dispatch_async(dispatch_get_main_queue(), ^{
                logEvent(@"permission", @{@"granted":@(granted), @"error":@(error.code)});
            });
        }];
    }
    if (self.presentedModal) return;
    self.presentedModal = YES;
    if ([scenario isEqual:@"picker"]) {
        UIDocumentPickerViewController *picker = [[UIDocumentPickerViewController alloc] initForOpeningContentTypes:@[UTTypePlainText]];
        picker.delegate = self;
        [self presentViewController:picker animated:YES completion:nil];
    }
    if ([scenario isEqual:@"share"]) {
        UIActivityViewController *share = [[UIActivityViewController alloc] initWithActivityItems:@[@"Example"] applicationActivities:nil];
        share.completionWithItemsHandler = ^(UIActivityType activity, BOOL completed, NSArray *items, NSError *error) {
            logEvent(@"share", @{@"activity":activity ?: @"", @"completed":@(completed), @"error":@(error.code)});
        };
        [self presentViewController:share animated:YES completion:nil];
    }
    if ([scenario isEqual:@"alert"] || [scenario isEqual:@"sheet"]) {
        UIAlertController *alert = [UIAlertController alertControllerWithTitle:@"Save changes?" message:@"Choose an action." preferredStyle:[scenario isEqual:@"sheet"] ? UIAlertControllerStyleActionSheet : UIAlertControllerStyleAlert];
        for (NSString *label in @[@"Cancel",@"Save"]) {
            [alert addAction:[UIAlertAction actionWithTitle:label style:[label isEqual:@"Cancel"] ? UIAlertActionStyleCancel : UIAlertActionStyleDefault handler:^(UIAlertAction *action) {
                logEvent(@"alert",@{@"choice":action.title});
            }]];
        }
        [self presentViewController:alert animated:YES completion:nil];
    }
    logEvent(@"ready",@{@"images":images(),@"table":NSStringFromCGRect(self.table.frame)});
}
- (void)textFieldDidEndEditing:(UITextField *)field {
    logEvent(@"ended", @{@"secure":@(field.secureTextEntry)});
}
- (BOOL)textFieldShouldReturn:(UITextField *)field {
    logEvent(@"return", @{@"secure":@(field.secureTextEntry), @"matched":@([field.text isEqual:@"Sample7!"])});
    [field resignFirstResponder];
    return YES;
}
- (void)edited:(UITextField *)field {
    if ([scenario isEqual:@"type-filter"]) field.text = field.text.uppercaseString;
    if ([scenario isEqual:@"type-blur"] || [scenario isEqual:@"type-secure-blur"]) [field resignFirstResponder];
    if (field.secureTextEntry) {
        logEvent(@"edited", @{@"value": @"redacted", @"empty": @(field.text.length == 0),
                             @"first": @([field.text isEqual:@"Sample7!"]),
                             @"second": @([field.text isEqual:@"Next1234"])});
    } else {
        logEvent(@"edited", @{@"value":field.text});
    }
}
- (NSInteger)tableView:(UITableView *)tableView numberOfRowsInSection:(NSInteger)section { return 100; }
- (UITableViewCell *)tableView:(UITableView *)tableView cellForRowAtIndexPath:(NSIndexPath *)indexPath {
    UITableViewCell *cell=[tableView dequeueReusableCellWithIdentifier:@"Row"];
    if(!cell) cell=[[UITableViewCell alloc]initWithStyle:UITableViewCellStyleDefault reuseIdentifier:@"Row"];
    NSInteger row=indexPath.row+1;
    NSString *label=[NSString stringWithFormat:@"Row %ld",(long)row];
    UIListContentConfiguration *content=cell.defaultContentConfiguration;
    content.text=label;
    cell.contentConfiguration=content;
    cell.isAccessibilityElement=YES;
    cell.accessibilityLabel=label;
    cell.accessibilityIdentifier=[NSString stringWithFormat:@"row-%ld",(long)row];
    cell.accessibilityTraits=UIAccessibilityTraitButton;
    return cell;
}
- (void)tableView:(UITableView *)tableView didSelectRowAtIndexPath:(NSIndexPath *)path {
    self.header.text=[NSString stringWithFormat:@"Selected %ld",(long)path.row+1];
    [tableView deselectRowAtIndexPath:path animated:NO];
    logEvent(@"selected",@{@"row":@(path.row+1),@"images":images()});
}
- (void)scrollViewDidEndDragging:(UIScrollView *)view willDecelerate:(BOOL)decelerate {
    logEvent(@"endDrag",@{@"decelerate":@(decelerate), @"x":@(view.contentOffset.x), @"rail":@(view == self.rail)});
}
- (void)scrollViewDidEndDecelerating:(UIScrollView *)view { logEvent(@"rest",@{}); }
@end
@interface SceneDelegate : UIResponder <UIWindowSceneDelegate>
@property(nonatomic,strong) UIWindow *window;
@end
@implementation SceneDelegate
- (BOOL)activate:(UIAccessibilityCustomAction *)action {
    logEvent(@"customAction", @{@"name":action.name});
    return YES;
}
- (void)scene:(UIScene *)scene willConnectToSession:(UISceneSession *)session options:(UISceneConnectionOptions *)opts {
    self.window=[[FlowWindow alloc]initWithWindowScene:(UIWindowScene *)scene];
    if ([scenario isEqual:@"navigation"]) {
        UIViewController *inbox = [UIViewController new];
        inbox.title = @"Inbox";
        inbox.view.backgroundColor = UIColor.whiteColor;
        UIViewController *details = [UIViewController new];
        details.title = @"Details";
        details.view.backgroundColor = UIColor.whiteColor;
        UILabel *row = [[UILabel alloc] initWithFrame:CGRectMake(20,250,300,65)];
        row.text = @"Message";
        row.isAccessibilityElement = YES;
        row.accessibilityCustomActions = @[
            [[UIAccessibilityCustomAction alloc] initWithName:@"Reply" target:self selector:@selector(activate:)],
            [[UIAccessibilityCustomAction alloc] initWithName:@"Archive" target:self selector:@selector(activate:)]
        ];
        [details.view addSubview:row];
        UINavigationController *stack = [[UINavigationController alloc] initWithRootViewController:inbox];
        [stack pushViewController:details animated:NO];
        self.window.rootViewController = stack;
    } else {
        self.window.rootViewController=[ViewController new];
    }
    [self.window makeKeyAndVisible];
}
@end
@interface AppDelegate : UIResponder <UIApplicationDelegate> @end
@implementation AppDelegate
- (BOOL)application:(UIApplication *)application didFinishLaunchingWithOptions:(NSDictionary *)opts {
    NSString *path=[NSHomeDirectory() stringByAppendingPathComponent:@"Documents/trace.jsonl"];
    if (![NSFileManager.defaultManager fileExistsAtPath:path]) [NSFileManager.defaultManager createFileAtPath:path contents:nil attributes:nil];
    trace=[NSFileHandle fileHandleForWritingAtPath:path];
    [trace seekToEndOfFile];
    NSString *config = [NSHomeDirectory() stringByAppendingPathComponent:@"Documents/scenario"];
    scenario = [NSString stringWithContentsOfFile:config encoding:NSUTF8StringEncoding error:nil];
    logEvent(@"launch",@{@"images":images()});
    return YES;
}
@end
int main(int argc,char **argv) {
    @autoreleasepool { return UIApplicationMain(argc,argv,nil,NSStringFromClass(AppDelegate.class)); }
}
