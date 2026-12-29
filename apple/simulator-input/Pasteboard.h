// UIKit loads XCTTargetBootstrap in a simulator. Submit an inline text item
// directly to the simulator's pasteboard service instead.
@protocol SimulatorPasteboardItem
+ (id)itemWithData:(NSData *)data type:(NSString *)type;
@end

@protocol SimulatorPasteboardCollection
- (instancetype)initWithItems:(NSArray *)items;
- (void)setName:(NSString *)name;
- (BOOL)isGeneralPasteboard;
- (void)setLocalOnly:(BOOL)local;
- (id)dataConsumersEndpoint;
@end

@protocol SimulatorPasteboardServer
+ (id<SimulatorPasteboardServer>)defaultConnection;
- (id)savePasteboard:(id)board dataProviderEndpoint:(id)endpoint error:(NSError **)error;
@end

static int writePasteboard(const char *byteCount) {
  // EOF on a cancelled pipe must not publish a prefix or clear the clipboard.
  NSData *data = NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  if (!data || ![[@(data.length) stringValue] isEqualToString:@(byteCount)]) return 1;
  if (!dlopen("/System/Library/PrivateFrameworks/Pasteboard.framework/Pasteboard", RTLD_NOW)) return 1;
  Class<SimulatorPasteboardItem> itemClass = NSClassFromString(@"PBItem");
  Class<SimulatorPasteboardServer> serverClass = NSClassFromString(@"PBServerConnection");
  @try {
    id item = [itemClass itemWithData:data type:@"public.utf8-plain-text"];
    if (!item) return 1;
    id<SimulatorPasteboardCollection> board = [(id<SimulatorPasteboardCollection>)[NSClassFromString(@"PBItemCollection") alloc]
                                               initWithItems:@[item]];
    [board setName:@"com.apple.UIKit.pboard.general"];
    if (![board isGeneralPasteboard]) return 1;
    [board setLocalOnly:YES];
    // Even an inline item needs an endpoint for the server to serialize it.
    id endpoint = [board dataConsumersEndpoint];
    id<SimulatorPasteboardServer> server = [serverClass defaultConnection];
    if (!endpoint || !server) return 1;
    NSError *error = nil;
    id reply = [server savePasteboard:board dataProviderEndpoint:endpoint error:&error];
    return reply && !error ? 0 : 2;
  } @catch (NSException *exception) {
    // A private selector may change. Do not log its arguments or repeat a write.
    return 2;
  }
}
