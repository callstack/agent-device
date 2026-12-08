/**
 * The one owner of a snapshot node's published `kind` (#3531): class normalization, the canonical
 * presenter vocabulary, the precedence that lets typed facts and declared semantics outrank the
 * native class, the iOS tab-ownership rule, and the released type-only spelling that `role=`
 * keeps accepting. `kind` is a role/category, never proof of editability, enabledness,
 * checkedness or actionability; those stay facts on the node.
 */

/** The vocabulary family a capture's `type`/`role` strings come from, decided by its producer. */
export type SnapshotRoleDialect = 'apple' | 'android' | 'macos' | 'web' | 'linux' | 'harmonyos';

/** The container that owns an iOS button item, proven on the acquisition before projection. */
export type SnapshotTabOwner = 'tab-bar' | 'segmented-control';

/**
 * Role facts an acquisition proved on its complete tree and that projection or scoping may later
 * remove the evidence for. Absence proves no owner.
 */
export type SnapshotRoleContext = Readonly<{ tabOwner?: SnapshotTabOwner }>;

/** The node facts role resolution reads; every other field of a node is irrelevant to its kind. */
export type SnapshotRoleEvidence = Readonly<{
  type?: string;
  role?: string;
  editable?: boolean;
  heading?: boolean;
  roleDescription?: string;
  iosValueSemantics?: Readonly<{ role?: string }>;
  roleContext?: SnapshotRoleContext;
}>;

type SnapshotRoleTreeNode = SnapshotRoleEvidence &
  Readonly<{ index: number; parentIndex?: number }>;

/** Normalized class or role name → canonical kind. Keys are lowercase, prefix-free class leaves. */
const CANONICAL_ROLES: Readonly<Record<string, string>> = {
  application: 'application',
  axapplication: 'application',
  window: 'window',
  axwindow: 'window',
  axfloatingwindow: 'window',
  axsystemfloatingwindow: 'window',
  button: 'button',
  axbutton: 'button',
  imagebutton: 'button',
  materialbutton: 'button',
  appcompatbutton: 'button',
  voicedictationbutton: 'button',
  statictext: 'text',
  text: 'text',
  label: 'text',
  checkedtextview: 'text',
  rctparagraphcomponentview: 'text',
  axstatictext: 'text',
  textbox: 'text-field',
  textfield: 'text-field',
  securetextfield: 'text-field',
  edittext: 'text-field',
  reactedittext: 'text-field',
  textinputedittext: 'text-field',
  appcompatedittext: 'text-field',
  autocompletetextview: 'text-field',
  multiautocompletetextview: 'text-field',
  axtextfield: 'text-field',
  textview: 'text-view',
  textarea: 'text-view',
  axtextarea: 'text-view',
  searchfield: 'search',
  searchview: 'search',
  searchbox: 'search',
  search: 'search',
  switch: 'switch',
  switchcompat: 'switch',
  switchmaterial: 'switch',
  togglebutton: 'switch',
  checkbox: 'checkbox',
  materialcheckbox: 'checkbox',
  axcheckbox: 'checkbox',
  radio: 'radio',
  radiobutton: 'radio',
  axradiobutton: 'radio',
  slider: 'slider',
  seekbar: 'slider',
  appcompatseekbar: 'slider',
  axslider: 'slider',
  combobox: 'combobox',
  spinner: 'combobox',
  axcombobox: 'combobox',
  spinbutton: 'spinbutton',
  stepper: 'spinbutton',
  numberpicker: 'spinbutton',
  picker: 'picker',
  tab: 'tab',
  bottomnavigationitemview: 'tab',
  tablayout$tabview: 'tab',
  tabbar: 'tab-bar',
  tablist: 'tab-bar',
  tablayout: 'tab-bar',
  tabwidget: 'tab-bar',
  tabhost: 'tab-bar',
  bottomnavigationview: 'tab-bar',
  segmentedcontrol: 'segmented-control',
  heading: 'heading',
  link: 'link',
  axlink: 'link',
  image: 'image',
  img: 'image',
  imageview: 'image',
  aximage: 'image',
  group: 'group',
  generic: 'group',
  view: 'group',
  viewgroup: 'group',
  framelayout: 'group',
  linearlayout: 'group',
  relativelayout: 'group',
  constraintlayout: 'group',
  container: 'group',
  composeview: 'group',
  viewfactoryholder: 'group',
  cardview: 'group',
  axgroup: 'group',
  axsplitgroup: 'group',
  list: 'list',
  listview: 'list',
  abslistview: 'list',
  recyclerview: 'list',
  gridview: 'list',
  axlist: 'list',
  listitem: 'list-item',
  collectionview: 'collection',
  cell: 'cell',
  axcell: 'cell',
  row: 'row',
  table: 'table',
  axtable: 'table',
  scrollview: 'scroll-area',
  horizontalscrollview: 'scroll-area',
  nestedscrollview: 'scroll-area',
  scrollarea: 'scroll-area',
  axscrollarea: 'scroll-area',
  scrollbar: 'scrollbar',
  axscrollbar: 'scrollbar',
  tree: 'tree',
  axoutline: 'tree',
  treeitem: 'tree-item',
  navigationbar: 'navigation-bar',
  toolbar: 'toolbar',
  axtoolbar: 'toolbar',
  menu: 'menu',
  menulistpopup: 'menu',
  axmenu: 'menu',
  menubar: 'menu-bar',
  axmenubar: 'menu-bar',
  menuitem: 'menu-item',
  menubaritem: 'menu-item',
  axmenuitem: 'menu-item',
  axmenubaritem: 'menu-item',
  alert: 'alert',
  alertdialog: 'alert',
  dialog: 'dialog',
  bottomsheetdialog: 'dialog',
  axdialog: 'dialog',
  axsystemdialog: 'dialog',
  sheet: 'sheet',
  axsheet: 'sheet',
  activityindicator: 'activity-indicator',
  progressindicator: 'progress-indicator',
  progressbar: 'progress-indicator',
  statusbar: 'status',
  status: 'status',
  webview: 'webview',
  document: 'document',
  axwebarea: 'document',
  keyboard: 'keyboard',
  softinputwindow: 'keyboard',
  key: 'key',
  keyboard$key: 'key',
  form: 'form',
  paragraph: 'paragraph',
  option: 'option',
  note: 'note',
  separator: 'separator',
  tooltip: 'tooltip',
  timer: 'timer',
  audio: 'audio',
  video: 'video',
  footnote: 'footnote',
  titlebar: 'title-bar',
  dateeditor: 'date-editor',
  radiogroup: 'radiogroup',
};

/** Where one producer family spells a class differently from the shared table. */
const DIALECT_ROLES: Readonly<
  Partial<Record<SnapshotRoleDialect, Readonly<Record<string, string>>>>
> = {
  android: { textview: 'text' },
  harmonyos: { column: 'group', row: 'group' },
};

/** Kinds an explicit `editable=true` keeps; any other class becomes a text field. */
const TEXT_INPUT_ROLES: ReadonlySet<string> = new Set([
  'text-field',
  'text-view',
  'search',
  'combobox',
]);

/** The exact, case- and whitespace-normalized English role descriptions read as declared roles. */
const DESCRIPTION_ROLE_KEYS: Readonly<Record<string, string>> = {
  link: 'link',
  alert: 'alert',
  checkbox: 'checkbox',
  'combo box': 'combobox',
  menu: 'menu',
  'menu bar': 'menubar',
  'menu item': 'menuitem',
  'progress bar': 'progressbar',
  'radio button': 'radiobutton',
  'radio group': 'radiogroup',
  'scroll bar': 'scrollbar',
  'spin button': 'spinbutton',
  switch: 'switch',
  tab: 'tab',
  'tab list': 'tablist',
  timer: 'timer',
  'tool bar': 'toolbar',
  heading: 'heading',
  header: 'heading',
};

/** Native UIKit classes that are tab items by themselves, matched exactly. */
const IOS_TAB_ITEM_CLASSES: ReadonlySet<string> = new Set(['_UITabButton', 'UITabBarButton']);

const TAB_OWNERS: Readonly<Record<string, SnapshotTabOwner>> = {
  tabbar: 'tab-bar',
  segmentedcontrol: 'segmented-control',
};

/** Wrappers the iOS tab-ownership walk may pass through between an item and its owner. */
const IOS_STRUCTURAL_WRAPPERS: ReadonlySet<string> = new Set(['other', 'group']);

/**
 * The node's canonical kind, from typed evidence in precedence order: explicit `editable=true`,
 * then `heading=true`, then a recognized declared role (`iosValueSemantics.role`, then an
 * allowlisted `roleDescription`), then the native class with its carried tab ownership, and
 * otherwise the released unknown-type spelling. `editable=false`, `heading=false`, disabled,
 * checked, password and selected facts never change the kind.
 */
export function resolveSnapshotRole(
  node: SnapshotRoleEvidence,
  dialect?: SnapshotRoleDialect,
): string {
  const native = nativeRole(node, dialect);
  if (node.editable === true) {
    return native !== undefined && TEXT_INPUT_ROLES.has(native) ? native : 'text-field';
  }
  if (node.heading === true) return 'heading';
  return declaredRole(node) ?? native ?? legacySnapshotRoleSpelling(node.type ?? 'Element');
}

function nativeRole(
  node: SnapshotRoleEvidence,
  dialect: SnapshotRoleDialect | undefined,
): string | undefined {
  const type = node.type ?? 'Element';
  const role = classRole(type, dialect) ?? macosNativeRole(node, dialect);
  if (role !== 'button') return role;
  const tabItem =
    IOS_TAB_ITEM_CLASSES.has(node.role ?? '') || isSnapshotTabOwner(node.roleContext?.tabOwner);
  return tabItem ? 'tab' : role;
}

/** A macOS `type` can be an unknown subrole; the published AX role then names the category. */
function macosNativeRole(
  node: SnapshotRoleEvidence,
  dialect: SnapshotRoleDialect | undefined,
): string | undefined {
  const role = node.role;
  if (!role?.startsWith('AX') || (dialect !== 'macos' && dialect !== undefined)) return undefined;
  return classRole(role, dialect);
}

function classRole(type: string, dialect: SnapshotRoleDialect | undefined): string | undefined {
  const key = classKey(type, dialect);
  const dialectRoles = dialect === undefined ? undefined : DIALECT_ROLES[dialect];
  if (dialectRoles && Object.hasOwn(dialectRoles, key)) return dialectRoles[key];
  if (dialect === undefined && key === 'textview') {
    return isReleasedAndroidClass(type) ? 'text' : 'text-view';
  }
  return Object.hasOwn(CANONICAL_ROLES, key) ? CANONICAL_ROLES[key] : undefined;
}

/**
 * Lowercase class name without the XCUI prefix. An Android producer's dotted class resolves by its
 * leaf (`$` nested names stay whole). Without producer context only the released Android package
 * prefixes count, because a dotted name alone is not proof of Android.
 */
function classKey(type: string, dialect: SnapshotRoleDialect | undefined): string {
  const key = type
    .trim()
    .replaceAll(/XCUIElementType/gi, '')
    .toLowerCase();
  const javaClass =
    dialect === 'android' || (dialect === undefined && isReleasedAndroidClass(type));
  return javaClass && key.includes('.') ? key.slice(key.lastIndexOf('.') + 1) : key;
}

function declaredRole(node: SnapshotRoleEvidence): string | undefined {
  const semanticRole = node.iosValueSemantics?.role;
  if (semanticRole !== undefined && Object.hasOwn(CANONICAL_ROLES, semanticRole)) {
    return CANONICAL_ROLES[semanticRole];
  }
  const description = node.roleDescription?.trim().replaceAll(/\s+/g, ' ').toLowerCase();
  if (description === undefined || !Object.hasOwn(DESCRIPTION_ROLE_KEYS, description)) {
    return undefined;
  }
  return CANONICAL_ROLES[DESCRIPTION_ROLE_KEYS[description]!];
}

function isSnapshotTabOwner(value: unknown): value is SnapshotTabOwner {
  return value === 'tab-bar' || value === 'segmented-control';
}

/**
 * Records `roleContext.tabOwner` on each iOS `Button` whose owning ancestry is a `TabBar` or
 * `SegmentedControl`, passing only structural `Other`/`Group` wrappers. Any other ancestor (a
 * control, a tab item, a content container) ends the walk without an owner, as do missing and
 * cyclic ancestry. Runs on the complete acquisition so scoped projections keep the fact; the Swift
 * runner applies the same rule to its own acquisition (`SnapshotAcquisition`).
 */
export function annotateIosTabOwnership<T extends SnapshotRoleTreeNode>(nodes: readonly T[]): T[] {
  const byIndex = new Map(nodes.map((node) => [node.index, node]));
  return nodes.map((node) => {
    const tabOwner = iosTabOwnerOf(node, byIndex);
    return tabOwner === undefined
      ? node
      : { ...node, roleContext: { ...node.roleContext, tabOwner } };
  });
}

function iosTabOwnerOf(
  node: SnapshotRoleTreeNode,
  byIndex: ReadonlyMap<number, SnapshotRoleTreeNode>,
): SnapshotTabOwner | undefined {
  if (classKey(node.type ?? '', 'apple') !== 'button') return undefined;
  const visited = new Set([node.index]);
  let parentIndex = node.parentIndex;
  while (parentIndex !== undefined && !visited.has(parentIndex)) {
    visited.add(parentIndex);
    const parent = byIndex.get(parentIndex);
    if (parent === undefined) return undefined;
    const key = classKey(parent.type ?? '', 'apple');
    if (Object.hasOwn(TAB_OWNERS, key)) return TAB_OWNERS[key];
    if (!IOS_STRUCTURAL_WRAPPERS.has(key)) return undefined;
    parentIndex = parent.parentIndex;
  }
  return undefined;
}

/**
 * The type-only role spelling released before #3531, pinned verbatim so `role=` keeps
 * accepting each node's historical spelling while the recorder still writes it. Never extended:
 * new vocabulary belongs in {@link resolveSnapshotRole}.
 */
export function legacySnapshotRoleSpelling(type: string): string {
  let normalized = type.replaceAll(/XCUIElementType/gi, '').toLowerCase();
  const isAndroidClass = isReleasedAndroidClass(type);
  if (normalized.includes('.')) {
    normalized = normalized
      .replace(/^android\.widget\./, '')
      .replace(/^android\.view\./, '')
      .replace(/^android\.webkit\./, '')
      .replace(/^androidx\./, '')
      .replace(/^com\.google\.android\./, '')
      .replace(/^com\.android\./, '');
    if (isAndroidClass && normalized.includes('.')) {
      normalized = normalized.slice(normalized.lastIndexOf('.') + 1);
    }
  }
  if (normalized === 'textview') return isAndroidClass ? 'text' : 'text-view';
  return (
    (Object.hasOwn(LEGACY_ROLE_LABELS, normalized) ? LEGACY_ROLE_LABELS[normalized] : undefined) ||
    normalized ||
    'element'
  );
}

function isReleasedAndroidClass(type: string): boolean {
  return (
    type.includes('.') &&
    (type.startsWith('android.') || type.startsWith('androidx.') || type.startsWith('com.'))
  );
}

const LEGACY_ROLE_LABELS: Readonly<Record<string, string>> = {
  application: 'application',
  navigationbar: 'navigation-bar',
  tabbar: 'tab-bar',
  button: 'button',
  imagebutton: 'button',
  link: 'link',
  cell: 'cell',
  statictext: 'text',
  checkedtextview: 'text',
  textbox: 'text-field',
  textfield: 'text-field',
  edittext: 'text-field',
  textarea: 'text-view',
  switch: 'switch',
  slider: 'slider',
  image: 'image',
  imageview: 'image',
  webview: 'webview',
  framelayout: 'group',
  linearlayout: 'group',
  relativelayout: 'group',
  constraintlayout: 'group',
  viewgroup: 'group',
  view: 'group',
  listview: 'list',
  recyclerview: 'list',
  collectionview: 'collection',
  searchfield: 'search',
  heading: 'heading',
  activityindicator: 'activity-indicator',
  progressindicator: 'progress-indicator',
  segmentedcontrol: 'segmented-control',
  group: 'group',
  window: 'window',
  checkbox: 'checkbox',
  radio: 'radio',
  menuitem: 'menu-item',
  toolbar: 'toolbar',
  scrollarea: 'scroll-area',
  scrollview: 'scroll-area',
  nestedscrollview: 'scroll-area',
  table: 'table',
};
