#import <notify.h>

#import "RunnerObjCExceptionCatcher.h"
#import "RunnerAXSnapshotBridge.h"
#import "RunnerSimulatorKeyboard.h"
#import "RunnerSimulatorTouch.h"
#import "RunnerSnapshotBridge.h"
#import "RunnerSynthesizedGesture.h"
#import "RunnerSynthesizedTextEntry.h"
#import "RunnerXCTestEventBridge.h"
// The packaged runner omits UnitTests/. OTHER_CFLAGS defines do not reach this header.
#if __has_include("UnitTests/RunnerSnapshotBridgeReaderRequest.h")
#import "UnitTests/RunnerSnapshotBridgeReaderRequest.h"
#endif
#if __has_include("UnitTests/RunnerAXModalScopeCapture.h")
#import "UnitTests/RunnerAXModalScopeCapture.h"
#endif
#if __has_include("UnitTests/RunnerEdgeContactTesting.h")
#import "UnitTests/RunnerEdgeContactTesting.h"
#endif
// The bridge's private reader plumbing, so the unit bundle can pin what the reader copies
// verbatim (#5641).
#if __has_include("UnitTests/RunnerAXSnapshotBridge+Internal.h")
#import "UnitTests/RunnerAXSnapshotBridge+Internal.h"
#endif

#if __has_include("UnitTests/RunnerSnapshotBridgeTesting.h")
#import "UnitTests/RunnerSnapshotBridgeTesting.h"
#endif
