# Foldable Apple verification

Before capture changes, read ADR 0025.
For default-set capture, run `xcrun devicectl device info displays --device <udid>`.
For scoped capture or rotation, run `xcrun simctl --set <set> spawn <udid> ~/.agent-device/fold-helper/<key>/fold-helper panels`.
For default-set rotation, omit `--set <set>`.

- Input routing: after each pose change, verify a fresh control.
  A successful synthesis acknowledgement does not prove a hit.
  Examine the runner and simulator `testmanagerd`/BackBoard logs for display identity and delivery.
  The resolved app window owns gesture coordinates and its target screen.
- Pose: a pose change makes every earlier ref and coordinate stale.
  After it, take a fresh snapshot.
  Verify locally with Device Hub stopped and the simulator booted through `simctl boot`.
  Test both sets (`--ios-simulator-device-set`):
  - All three poses.
  - Capture of the active panel.
  - An app interaction.
  Until GHA supports the runtime, Duo coverage remains local.
  After a fresh boot, a closed hinge can keep the inner panel lit for more than 30 seconds.
- To launch on iOS 27.0/27.1, iOS 27 SDK apps need UIScene lifecycle.
- The iOS 27.1 runtime (24A94425) accepts only the iPhone Duo device type.
  For a non-foldable control, use another runtime.
