export const IOS_BOOT_TIMEOUT_MS = 180_000;

export const IOS_SIMCTL_LIST_TIMEOUT_MS = 60_000;

export const IOS_APP_LAUNCH_TIMEOUT_MS = 60_000;

export const IOS_DEVICECTL_TIMEOUT_MS = 20_000;
/** The smallest `--timeout` in seconds devicectl accepts; smaller values exit 64 before querying. */
export const IOS_DEVICECTL_MIN_TIMEOUT_SECONDS = 5;

export const IOS_DEVICE_READY_TIMEOUT_MS = 15_000;
export const IOS_DEVICE_READY_COMMAND_TIMEOUT_BUFFER_MS = 3_000;

export const IOS_DEVICE_INSTALL_TIMEOUT_MS = 120_000;
export const IOS_APP_UNINSTALL_TIMEOUT_MS = 20_000;

export const IOS_SIMULATOR_SHOW_TIMEOUT_MS = 10_000;

export const IOS_SIMULATOR_TERMINATE_TIMEOUT_MS = 15_000;

/**
 * How long a Simulator `simctl openurl` may take. CoreSimulator can hold an URL hand-off for
 * minutes while it is wedged, and every other simctl call this open makes is bounded; the bound
 * stays well under the daemon request budget so the open answers with its own typed reason and
 * kills the child instead of being cancelled around a still-running `openurl`.
 */
export const IOS_SIMULATOR_OPENURL_TIMEOUT_MS = 20_000;

export const IOS_SIMULATOR_SCREENSHOT_TIMEOUT_MS = 20_000;

// The CoreDevice panel probe runs on the same request budget as the capture it
// precedes, so its budget must stay clearly below that capture's deadline: a
// wedged CoreDevice must not spend the screenshot's own time and trip the
// request-level daemon reset. Measured probe cost is ~0.2s.
export const IOS_APPLE_DISPLAY_PROBE_TIMEOUT_MS = 5_000;
/**
 * A guest panel table comes from a helper that the first read on a host also
 * builds. This ceiling on the whole read, build included, stays below the capture's own budget.
 */
export const IOS_GUEST_DISPLAY_PROBE_BUDGET_MS = 15_000;
/**
 * One guest hinge read, before its sampling window: the fold helper waits at most 3s for its first
 * CoreMotion sample, so this exec deadline only guards a wedged `simctl spawn`.
 */
export const IOS_HINGE_ANGLE_READ_TIMEOUT_MS = 4_000;
/**
 * How many hinge reads a dispatched hinge request gets to reach its pose before the pose is refused.
 * With the window below, the settle budget is about 9 seconds of hinge observation. The fold request
 * envelope (`FOLD_REQUEST_TIMEOUT_MS`) covers this budget's worst case, so raise them together.
 */
export const IOS_FOLD_POSE_SETTLE_ATTEMPTS = 8;
/**
 * The sampling window of every hinge read after the first. A guest read otherwise returns in about
 * 0.3s, so without a deliberate gap two reads of a moving hinge could land close enough together to
 * look settled. The helper spends the window inside the simulator and reports its latest sample.
 */
export const IOS_FOLD_POSE_READ_INTERVAL_MS = 1_000;
/** Two consecutive reads this close together mean the hinge has stopped moving. */
export const IOS_FOLD_POSE_STABLE_DEGREES = 0.5;
/**
 * How long a verified named pose waits for the guest panel table to light that pose's panel. The
 * hinge reaches its stop before panel power switches, and the table can report both panels lit for
 * a few seconds in between. Lit-panel reads repeat at the interval below. Each read's timeout ends
 * at this deadline, so the wait costs about one read at `IOS_APPLE_DISPLAY_PROBE_TIMEOUT_MS`. A read
 * that times out also gets the helper's 1 s kill grace, so the wait can end up to 1 s past it.
 */
export const IOS_FOLD_PANEL_SETTLE_TIMEOUT_MS = 5_000;
export const IOS_FOLD_PANEL_READ_INTERVAL_MS = 500;
/**
 * The last lit-panel read starts at the latest this long before the deadline above, so it has time
 * to answer.
 */
export const IOS_FOLD_PANEL_LAST_READ_MS = 500;
/**
 * Bounded lit-panel reads cover delayed HID effects and the two-lit interval after a fold.
 * A fixed picker value is sent once per lit panel; the remaining reads only observe.
 */
export const IOS_FOLDABLE_ORIENTATION_SETTLE_ATTEMPTS = 6;
export const IOS_FOLDABLE_ORIENTATION_SETTLE_MS = 600;

// CoreSimulator can briefly stall while it services the scale lookup immediately
// after a keyboard transition. Keep this bounded below the full capture budget.
export const IOS_SIMULATOR_SCREENSHOT_SCALE_TIMEOUT_MS = 15_000;
// A known single-panel capture reads its rotation beside the image, within this budget.
export const IOS_SIMULATOR_SCREENSHOT_ROTATION_PROBE_TIMEOUT_MS = 2_000;
// A rotation read still running this long after the image is written and the simulator's status
// bar is released is aborted, and the capture reports no rotation: the rotation is optional
// metadata and must not delay the image.
export const IOS_SIMULATOR_SCREENSHOT_ROTATION_GRACE_MS = 250;

/**
 * The boot-state read a skipped-boot-check capture makes after its own failure. It answers only
 * whether a re-boot is authorized, so it stays well under the 20s capture it follows: a wedged
 * CoreSimulator must not spend the recovery budget and turn one bounded capture into a stalled
 * request. A canceled request wins over this ceiling — the read carries the request's signal.
 */
export const IOS_SIMULATOR_SCREENSHOT_STATE_PROBE_TIMEOUT_MS = 5_000;

export const IOS_RUNNER_SCREENSHOT_COPY_TIMEOUT_MS = 20_000;

export const IOS_SIMULATOR_SCREENSHOT_RETRY_MAX_ATTEMPTS = 5;
export const IOS_SIMULATOR_SCREENSHOT_RETRY_BASE_DELAY_MS = 1_000;
export const IOS_SIMULATOR_SCREENSHOT_RETRY_MAX_DELAY_MS = 5_000;
