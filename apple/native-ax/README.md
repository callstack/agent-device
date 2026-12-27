# Native Simulator AX reader

This directory contains the snapshot reader without XCTest.
It is standalone. No product route uses it.

[`../snapshot-bridge`](../snapshot-bridge/README.md) reads the tree through `XCTAutomationSupport`.
For a snapshot, that framework makes one AXRuntime call as the automation client.
`NativeAxClient.m` makes the same call. UIKit builds the same dictionaries in the app.
The process loads no XCTest image and opens no `testmanagerd` session.

## Files

| File | Purpose |
| --- | --- |
| `NativeAxClient.m` | Implements the two classes and two functions that the bridge resolves by name. |
| `NativeAxRuntime.m` | Compiles the bridge runtime against that client, refuses its `XCTAutomationSupport` load, and adds the hit test. |
| `NativeAxRequest.m` | Adds the `hitTest` verb to the bridge request rules. |

The server, the recovery, the bounds, the ownership proof, and the wire format are the bridge's own files.
`packages/platform-apple/src/native-ax/` has the compile argv and the host half of `hitTest`.

## Hit test

`hitTest` takes a target `pid`, a `generation`, a point `x` and `y` in screen points, and `maxDurationMs`.
It answers the accessibility element at that point and the process that owns it.
It checks the foreground owner and a full-screen window before and after the read.

A hit can prove that another element is in front of the target.
It cannot prove that a touch reaches the target.
The hit test looks through a view that is not an accessibility element, but such a view can take the touch.
Thus, `admitPress` says `reachable`, not "will be delivered".

## Limits

- The reader returns a web page or an extension as an `AXRemoteElement` leaf, as the bridge does.
- While a system alert is in front, SpringBoard owns the screen. The reader refuses the app and can read SpringBoard.
- The reader turns on automation mode, as the bridge does.
- It uses private AXRuntime symbols. If one is absent, the reader refuses with `runtime-unavailable`.

## Connect it to the bridge

1. Add `NativeAxClient.m` to the bridge compile list and to its source fingerprint.
2. Remove the `XCTAutomationSupport` load from `SnapshotBridgeRuntime.m`.
3. Move the hit test and its verb into the bridge files, and delete the other two files here.
4. Add the new source to the published package files.

The XCTest runner also compiles the bridge reader. Keep `NativeAxClient.m` out of the runner, because the real XCTest classes are loaded there.
