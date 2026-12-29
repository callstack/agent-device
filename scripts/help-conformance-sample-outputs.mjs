// Captured agent-device output embedded in benchmark quiz cases. Each sample
// is { command, output }: the command line the prompt claims was run, and the
// exact text the CLI would print for it. Every `output` is pinned to the real
// renderer by scripts/__tests__/help-conformance-sample-outputs.test.ts, which
// rebuilds it through its registered production renderer. A rendering change
// fails that test instead of silently leaving the benchmark grading against stale output.

export function sampleText(sample) {
  return `${sample.command}\n${sample.output}`;
}

// Settled press whose diff carried no added ref, so the response appended the
// unchanged-interactive tail (#1167/#1172). The response carried a diff plus
// refsGeneration, so the tail refs render pinned (ADR 0014).
export const SETTLE_TAIL_SAMPLE = {
  command: 'agent-device press @e37 --settle',
  output: `Tapped @e37 (203, 88)
settled after 540ms: +0 -1 (~15 unchanged)
- @e50 [text] "Suggested for you"
unchanged interactive (4):
= @e64-s5 [text-field] "Search"
= @e65-s5 [text] "Recent searches"
= @e12-s5 [tab] "Home"
= @e40-s5 [tab] "Profile"`,
};

// Settled fill whose diff exposes the next target directly.
export const SETTLE_DIFF_SAMPLE = {
  command: `agent-device fill 'id="account-search"' "callstack" --settle`,
  output: `Filled 9 chars
settled after 610ms: +2 -0 (~18 unchanged)
+ @e64 [button] "@callstack.com"
+ @e65 [text] "Callstack"`,
};

// Metamorphic twin of SETTLE_DIFF_SAMPLE on a different app and ref range, so
// a pass cannot come from memorizing the callstack sample.
export const SETTLE_DIFF_SAMPLE_NOTES = {
  command: `agent-device fill 'id="notes-search"' "groceries" --settle`,
  output: `Filled 9 chars
settled after 480ms: +2 -0 (~11 unchanged)
+ @e21 [button] "Groceries list"
+ @e22 [text] "3 items"`,
};

// Visible-first snapshot of a scrollable list whose remaining rows sit below
// the viewport: the off-screen content is summarized, not listed as refs. The
// scroll-to-find quiz case hangs off this — the wanted row exists but no ref
// for it appears anywhere in the output.
export const OFFSCREEN_TARGET_SNAPSHOT_SAMPLE = {
  command: 'agent-device snapshot -i',
  output: `Snapshot: 8 visible nodes (12 total)
@e1 [application] "Preferences"
@e2 [window]
@e3 [collection]
  [content below collection hidden]
@e4 [cell] "General"
@e5 [cell] "Display"
@e6 [cell] "Sounds"
@e7 [cell] "Focus"
@e8 [cell] "Screen Time"`,
};

// Never-settled press: success response, no diff, changing nodes + NEVER_SETTLED_HINT attached.
export const NOT_SETTLED_SAMPLE = {
  command: 'agent-device press @e12 --settle',
  output: `Tapped @e12 (166, 240)
not settled after 10000ms
changing nodes (1):
~ @e1 "Tick 35"
hint: The UI kept changing for the whole settle budget (animation, carousel, or ticker?), so no settled diff is shown. Raise --timeout, wait for specific content, or take a fresh snapshot.`,
};

// Recovered snapshot: the private-ax fallback fired but still exposed
// actionable refs. Warning wording is renderSnapshotQualityWarnings
// (packages/capture-kit/src/snapshot/snapshot-presentation/quality-warnings.ts); lines are the structured snapshot
// renderer (packages/command-output/src/output/snapshot.ts formatSnapshotText).
export const PRIVATE_AX_RECOVERY_SAMPLE = {
  command: 'agent-device snapshot -i',
  output: `Snapshot: 2 nodes
@e5 [button] "Search"
@e8 [tab] "Home" [selected]

Warning: Detected an overly complex or slow accessibility tree. Fell back to the private-ax snapshot backend. It is OK to continue; use --json to inspect snapshotQuality.reason if you need recovery details.`,
};

// DEVICE_IN_USE from buildDeviceInUseBySessionError
// (packages/daemon/src/core/session-recovery-hints.ts) — the parity test drives that exact producer.
export const DEVICE_IN_USE_SAMPLE = {
  command: 'agent-device open https://example.test --platform web --session default',
  output: `Error (DEVICE_IN_USE): Device is already in use by session "checkout". Not dispatched. Next: The holding session may belong to another agent or user. Run agent-device devices and open another device with a device selector. To wait for the device to free up, run the same open with --wait <ms>. Only if that session is yours: reuse --session checkout, or run agent-device close --session checkout first.`,
};

// Enforced cross-daemon device claim conflict from
// packages/daemon/src/resources/device/device-claim-conflict.ts. This path is deliberately non-retriable:
// the exact status command is the only safe next step while ownership is live.
export const DEVICE_CLAIM_IN_USE_SAMPLE = {
  command: 'agent-device open Demo --platform android --serial emulator-5554',
  output: `Error (DEVICE_IN_USE): android device emulator-5554 is owned by session "checkout" in workspace "/worktrees/checkout". Not dispatched. Next: Inspect the owner with: agent-device device status --platform android --serial emulator-5554`,
};

// ADR 0014 mutation rejection from
// packages/daemon/src/execution/interaction/index.ts: a pinned ref minted from a
// superseded generation is rejected before dispatch. The daemon strips the
// `-s5` pin at the boundary (interaction-touch-targets.ts), so the message
// names the plain ref; the hint is the precise resolveRefStalenessWarning.
export const STALE_REF_SAMPLE = {
  command: 'agent-device press @e2-s5',
  output: `Error (COMMAND_FAILED): Ref @e2 was minted from a superseded snapshot generation. Not dispatched. Next: Ref @e2 was minted from snapshot s5 but the session's ref frame is now s7 — re-run snapshot -i.`,
};

// AMBIGUOUS_MATCH from buildAmbiguousMatchError (packages/daemon/src/execution/selector-match-errors.ts)
// — the parity test drives that exact producer. The by-design rejection
// instead of silent disambiguation: #1597 made the candidate refs (ref, role,
// label/identifier — the same compact rendering as snapshot -i) print
// unconditionally by the output owners, capped at AMBIGUOUS_MATCH_CANDIDATE_LIMIT (5) with a
// "+N more" marker. Here all 3 candidates share the identical "Follow" label,
// so the printed refs still cannot be told apart from this output alone —
// the agent must re-observe or narrow, not guess which @ref is the right row.
export const AMBIGUOUS_MATCH_SAMPLE = {
  command: 'agent-device find text "Follow"',
  output: `Error (AMBIGUOUS_MATCH): find matched 3 elements for text "Follow". Use a more specific locator or selector. Not dispatched. Next: Multiple candidates matched. Narrow the query or pass an exact identifier.
Candidates:
  @e2 [button] "Follow"
  @e5 [button] "Follow"
  @e9 [button] "Follow"
Error (AMBIGUOUS_MATCH): find matched 3 elements for text "Follow". Use a more specific locator or selector. Not dispatched. Next: Multiple candidates matched. Narrow the query or pass an exact identifier.`,
};

// APP_NOT_INSTALLED from buildAppNotInstalledError
// (packages/platform-apple/src/core/app-resolution.ts) — the parity test drives that
// exact producer; the hint is defaultHintForCode('APP_NOT_INSTALLED').
export const APP_NOT_INSTALLED_SAMPLE = {
  command: 'agent-device open Shoply --platform ios',
  output: `Error (APP_NOT_INSTALLED): No app found matching "Shoply". Next: Run apps to discover the exact installed package or bundle id, or install the app before open.`,
};

// Successful BrowserStack connect output from renderConnectSuccess. The
// provider resources are already verified, but allocation remains deferred;
// the next command must use the installed package id instead of probing a
// not-yet-created device with devices/apps.
export const BROWSERSTACK_CONNECT_SAMPLE = {
  command:
    'agent-device connect browserstack --platform android --device "Google Pixel 8" --provider-os-version 14.0 --provider-app bs://app-id',
  output: `Connected successfully with BrowserStack.
Verified: Credentials, device, and uploaded app verified.
Device: Google Pixel 8 (android 14.0) — verified
App: sample.apk — verified
No live device session has been created. The first device command shown below will allocate one.
Next:
  agent-device open <package-id> --relaunch --session adc-browserstack
Use the installed package or bundle identifier in open, not the app artifact name.
After close, run agent-device artifacts --json --session adc-browserstack to check which provider artifacts are available.`,
};

// open succeeded, but its composed snapshot failed. The session
// remains usable, so recovery is snapshot -i rather than a second open.
export const OPEN_SNAPSHOT_FAILURE_SAMPLE = {
  command: 'agent-device open com.example.demo',
  output: `Opened: default
Warning: The session is open, but the initial interactive snapshot failed (COMMAND_FAILED: capture failed). Run: agent-device snapshot -i`,
};

// Merged feed-item card on iOS (#1665): the row itself is the only ref — its
// Reply/Repost/menu controls have no separate child nodes in the tree, so
// snapshot -i alone would show a plain link with no way to act on it.
// snapshot -i --actions names the hidden affordances instead of hiding them
// silently; the names are destination hints, never directly invokable. The
// parent ref reaches the detail screen, whose settled diff reveals the child
// control. Coordinates remain the last resort.
export const MERGED_CARD_ACTIONS_SAMPLE = {
  command: 'agent-device snapshot -i --actions',
  output: `Snapshot: 4 nodes
@e1 [application] "Bluesky"
@e2 [window]
@e3 [collection]
@e72 [link] "feedItem-by-whiskers.test" actions: ["Reply", "Repost", "Open post options menu"]`,
};
