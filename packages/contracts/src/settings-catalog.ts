/**
 * Every `settings` setting, declared once: its accepted forms, where its app comes from, whether
 * naming an app can mean anything on each target family, and its help. Usage, parsing, app scope,
 * and help are derived from this table. Which target serves a setting is not declared here: each
 * runtime owner states that in its own settings facts, because owners that share a device shape
 * (a local iOS simulator and a Limrun iOS session) serve different settings.
 *
 * This module has no runtime imports, so the public client types can name it.
 */

export const PERMISSION_ACTIONS = ['grant', 'deny', 'reset'] as const;
export const PERMISSION_MODES = ['full', 'limited'] as const;

/** The app-scoped targets, the only ones `parsePermissionTarget` accepts. */
export const MOBILE_PERMISSION_TARGETS = [
  'all',
  'camera',
  'microphone',
  'photos',
  'contacts',
  'contacts-limited',
  'notifications',
  'calendar',
  'location',
  'location-always',
  'media-library',
  'motion',
  'reminders',
  'siri',
] as const;

export const MACOS_PERMISSION_TARGETS = [
  'accessibility',
  'screen-recording',
  'input-monitoring',
] as const;

export const TEXT_SIZE_CATEGORIES = [
  'extra-small',
  'small',
  'medium',
  'large',
  'extra-large',
  'extra-extra-large',
  'extra-extra-extra-large',
  'accessibility-medium',
  'accessibility-large',
  'accessibility-extra-large',
  'accessibility-extra-extra-large',
  'accessibility-extra-extra-extra-large',
] as const;

export const APPEARANCE_ACTIONS = ['light', 'dark', 'toggle'] as const;

/**
 * The exact Do Not Disturb mode Android holds, named against the framework's own `zen_mode`
 * vocabulary (`NotificationManager` interruption filters). `unknown` names a row value outside
 * that vocabulary — a device OEM's — without inventing a match for it.
 */
export const DND_MODES = ['off', 'priority', 'alarms', 'all', 'unknown'] as const;

export type DndMode = (typeof DND_MODES)[number];

/** The state a `value` setting takes to hand the value back to the device's own default. */
export const SETTING_RESET_STATE = 'reset';

export type PermissionAction = (typeof PERMISSION_ACTIONS)[number];
export type PermissionMode = (typeof PERMISSION_MODES)[number];
export type MobilePermissionTarget = (typeof MOBILE_PERMISSION_TARGETS)[number];
export type TextSizeCategory = (typeof TEXT_SIZE_CATEGORIES)[number];
export type AppearanceAction = (typeof APPEARANCE_ACTIONS)[number];

/**
 * `app-scoped`: the change lands on a bundle id or package. `device-level`: the same command
 * changes the whole device, so a named app is refused. `unknown`: not settled here; the owner's
 * own facts answer for a setting it does not serve.
 */
export type SettingsAppScope = 'app-scoped' | 'device-level' | 'unknown';

/** The macOS host, the rest of the Apple family, and every other target (Android, HarmonyOS, …). */
export type SettingsTargetFamily = 'apple' | 'mobile' | 'macos-host';

type FamilyAppScope = Readonly<Partial<Record<SettingsTargetFamily, SettingsAppScope>>>;

export type SettingForm = Readonly<
  | { kind: 'on-off'; appScope?: FamilyAppScope }
  | { kind: 'choice'; states: readonly string[] }
  | { kind: 'coordinates'; appScope?: FamilyAppScope }
  | {
      kind: 'permission';
      actions: readonly PermissionAction[];
      targets: readonly string[];
      modes?: readonly PermissionMode[];
    }
  | { kind: 'app-id' }
  /** One value the setting validates itself, or {@link SETTING_RESET_STATE}. */
  | { kind: 'value'; placeholder: string }
>;

export type SettingDefinition = Readonly<{
  forms: readonly SettingForm[];
  /** A bare `settings <setting>` reads the value the target holds. */
  readable?: true;
  /** `input`: a named app rides the request input. `positional`: it is the setting's own argument. */
  app?: 'input' | 'positional';
  /** A write is refused before dispatch when neither the request nor the session names an app. */
  appRequired?: true;
  /** Applies to every form; a form's own `appScope` overrides it. */
  appScope?: FamilyAppScope;
  help: string;
}>;

export const SETTINGS = {
  wifi: {
    forms: [{ kind: 'on-off' }],
    help: 'Android switches Wi-Fi with svc wifi. On a USB-connected iPhone managed by Xcode (CoreDevice), Settings changes the Wi-Fi switch. Use --json for its previous and confirmed states. An Apple simulator overrides only its status bar.',
  },
  bluetooth: {
    forms: [{ kind: 'on-off' }],
    app: 'input',
    appScope: { mobile: 'device-level' },
    help: 'Android over adb turns its Bluetooth adapter on or off with svc bluetooth, from Android 8.1. It reports the bluetooth state the device holds afterwards, or fails with bluetooth-not-applied or bluetooth-unreadable. A device without an adapter refuses with android_bluetooth_adapter_missing, and an adapter on a build older than 8.1 with android_bluetooth_command_unavailable, before anything changes. --app is refused.',
  },
  airplane: {
    forms: [{ kind: 'on-off' }],
    help: 'Android applies it through the connectivity service (Android 11+) and reports the airplaneMode that service holds; older builds fail without changing anything. A USB-connected iPhone managed by Xcode (CoreDevice) changes and reads back its Airplane Mode switch. Wi-Fi can remain enabled in Airplane Mode. An Apple simulator overrides only its status bar.',
  },
  'mobile-data': {
    forms: [{ kind: 'on-off' }],
    app: 'input',
    appScope: { mobile: 'device-level' },
    help: 'Android only. Runs svc data and reports the stored mobileData state, or fails with mobile-data-not-applied or mobile-data-unreadable. Multi-SIM read-back is not covered yet, and --app is refused.',
  },
  'keep-awake': {
    forms: [{ kind: 'on-off' }],
    app: 'input',
    appScope: { mobile: 'device-level' },
    help: 'Android holds its screen on while the device charges (svc power stayon true writes the charging mask, false clears it and does not restore a mask a user set), so a device on battery can still sleep; the write survives a reboot and outlives the session, so run off when the hold ends. --app is refused.',
  },
  location: {
    forms: [
      { kind: 'on-off', appScope: { apple: 'app-scoped', mobile: 'device-level' } },
      { kind: 'coordinates', appScope: { apple: 'device-level', mobile: 'device-level' } },
    ],
    app: 'input',
    help: "on|off writes Android's device-wide location_mode, and on an Apple simulator grants or revokes the app's location permission. set <lat> <lon> moves the device's own coordinates on Apple simulators and Android emulators.",
  },
  animations: {
    forms: [{ kind: 'on-off' }],
    help: 'Android sets its window, transition, and animator duration scales to 1 or 0.',
  },
  appearance: {
    forms: [{ kind: 'choice', states: APPEARANCE_ACTIONS }],
    help: 'Switches to light or dark mode, or toggles it, on Android, Apple simulators, and the macOS host. On APKSim the mode resets when the app restarts: after close, open --relaunch, or open with --launch-args or --activity.',
  },
  'text-size': {
    forms: [{ kind: 'choice', states: TEXT_SIZE_CATEGORIES }],
    readable: true,
    help: 'Reads the preferred text size without a category and applies one with it, on iPhone and iPad simulators (simctl content size) and Android (system font_scale). Android has no ladder of its own: a read names the nearest rung and reports the multiplier as platformValue. A running app adopts a new size at its next configuration change, so relaunch it.',
  },
  dnd: {
    forms: [{ kind: 'on-off' }],
    app: 'input',
    appScope: { mobile: 'device-level' },
    readable: true,
    help: 'Android only, and read-only so far: a bare `settings dnd` reads the exact Do Not Disturb mode the device holds from the global `zen_mode` row and reports it as `mode` (`off`, `priority`, `alarms`, `all`, or `unknown` for a value outside the framework vocabulary, which keeps the raw `platformValue`), with `on` true for every mode that suppresses notifications. `priority` still lets banners through, so a read alone does not promise a quiet run. Setting `on|off` is not served yet: an automatic rule or DND policy can own the mode, so agent-device does not change it. `--app` is refused.',
  },
  timezone: {
    forms: [{ kind: 'value', placeholder: 'iana-zone' }],
    app: 'input',
    appScope: { apple: 'device-level', mobile: 'device-level' },
    help: 'Sets the device time zone from an IANA name, such as Asia/Kolkata, on iPhone and iPad simulators (sets TZ in simulator launchd; applies only to apps launched afterwards and is lost when the simulator reboots; the status bar keeps the host time) and Android (the system time zone, with automatic time zone turned off). reset hands it back to the device default: the host Mac time zone on a simulator, and automatic time zone on Android, which applies the network zone a moment later. The response reports the time zone held before. --app is refused.',
  },
  locale: {
    forms: [{ kind: 'value', placeholder: 'locale-id' }],
    app: 'input',
    appScope: { apple: 'device-level', mobile: 'device-level' },
    help: 'Sets the device language and region from one locale id, such as en_IN or fr-CA, on iPhone and iPad simulators (AppleLanguages and AppleLocale) and Android 8.0 or newer (the system locale list). reset removes the simulator override, which leaves English with no region, and applies the system image default on Android. The response reports the locale held before. An iOS app reads the locale at launch, so relaunch it; Android applies it to running apps at once. --app is refused.',
  },
  faceid: {
    forms: [{ kind: 'choice', states: ['match', 'nonmatch', 'enroll', 'unenroll'] }],
    help: 'Simulates Face ID on iPhone and iPad simulators.',
  },
  touchid: {
    forms: [{ kind: 'choice', states: ['match', 'nonmatch', 'enroll', 'unenroll'] }],
    help: 'Simulates Touch ID on iPhone and iPad simulators.',
  },
  fingerprint: {
    forms: [{ kind: 'choice', states: ['match', 'nonmatch'] }],
    help: 'Simulates a fingerprint touch on Android emulators, and on devices that expose cmd fingerprint.',
  },
  'clear-app-state': {
    forms: [{ kind: 'app-id' }],
    app: 'positional',
    appRequired: true,
    appScope: { apple: 'app-scoped', mobile: 'app-scoped' },
    help: 'Clears the data of the positional app, the --app app, or the session app, and refuses two different apps. It leaves the keychain alone. An app with no data container, such as a simulator system app, refuses with app-no-data-container.',
  },
  'reset-keychain': {
    forms: [{ kind: 'choice', states: ['clear'] }],
    help: 'Resets the whole iOS simulator keychain, for every app on it: simctl has no per-app reset. A fresh-install reset needs this and clear-app-state; relaunch the app afterwards to see it signed out.',
  },
  permission: {
    forms: [
      {
        kind: 'permission',
        actions: PERMISSION_ACTIONS,
        targets: MOBILE_PERMISSION_TARGETS.filter((target) => target !== 'photos'),
      },
      {
        kind: 'permission',
        actions: PERMISSION_ACTIONS,
        targets: ['photos'],
        modes: PERMISSION_MODES,
      },
      { kind: 'permission', actions: ['grant', 'reset'], targets: MACOS_PERMISSION_TARGETS },
    ],
    app: 'input',
    appScope: { apple: 'app-scoped', mobile: 'app-scoped', 'macos-host': 'device-level' },
    help: 'Changes a permission of the --app app or the session app. An iOS simulator, local or Limrun, resolves --app to an installed bundle id or display name, and Android to an installed package. On iOS simulators, settings permission refuses an explicit notifications target. Use alert accept or alert dismiss to answer the notification prompt. On Android, deny|reset of a held permission kills a running app; the response reports priorGrantState and warns, and open <app> --relaunch restores it. Android needs a resolvable foreground user and changes nothing without one. On the macOS host, grant|reset change the host TCC grants for the three desktop targets and take no --app.',
  },
} as const satisfies Record<string, SettingDefinition>;

export type SettingName = keyof typeof SETTINGS;

export const SETTING_NAMES = Object.keys(SETTINGS) as readonly SettingName[];

/**
 * The settings whose definition is `readable`.
 *
 * A setting that is `readable` and named in `READ_ONLY_SETTINGS` serves no write anywhere, so it
 * leaves the writable union: a write-side switch is exhaustive over the writable names, and a
 * read-only name must be a compile error there rather than a runtime refusal hidden in a default.
 */
export const READ_ONLY_SETTINGS = ['dnd'] as const satisfies readonly SettingName[];

const readOnlySettings: ReadonlySet<string> = new Set(READ_ONLY_SETTINGS);

/** Whether a catalog name publishes only its bare read form and serves no write. */
export function settingIsReadOnly(name: string): boolean {
  return readOnlySettings.has(name);
}

export type ReadOnlySettingName = (typeof READ_ONLY_SETTINGS)[number];

export type WritableSettingName = Exclude<SettingName, ReadOnlySettingName>;

export type ReadableSetting = {
  [Name in SettingName]: (typeof SETTINGS)[Name] extends { readable: true } ? Name : never;
}[SettingName];

/** The definition of a setting name in any casing or padding, or `undefined` outside the catalog. */
export function settingDefinition(name: string | undefined): SettingDefinition | undefined {
  const normalized = name?.trim().toLowerCase();
  return normalized !== undefined && Object.hasOwn(SETTINGS, normalized)
    ? SETTINGS[normalized as SettingName]
    : undefined;
}
