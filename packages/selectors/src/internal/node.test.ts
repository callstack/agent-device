// #3021, #3531: the package-owned `role=` vocabulary shared by the `role=`
// selector term and the `find role=` locator, pinned in `node.ts` where it
// lives. The canonical spelling is the published `kind`; the deprecation window
// replays the node's released type-only kind (kernel
// `legacySnapshotRoleSpelling`) and `@agent-device/contracts` `normalizeType` —
// the SAME function `buildSelectorChainForNode` records chains through — so a
// drift in either owner moves the window with it instead of silently splitting
// replay.
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { attachRefs, resolveSnapshotRole, type SnapshotNode } from '@agent-device/kernel/snapshot';
import { isNodeEditable, roleSpellingsOfNode } from './node.ts';

function bareNode(type: string): SnapshotNode {
  return { index: 0, ref: 'e1', type, kind: resolveSnapshotRole({ type: type }) };
}

test('roleSpellingsOfNode leads with the kind the capture published', () => {
  const [node] = attachRefs([{ index: 0, type: 'XCUIElementTypeStaticText' }]);
  assert.ok(node);
  assert.equal(node.kind, 'text');
  // A production node built by `attachRefs` matches on its published `kind`
  // first; the documented meaning of `role=` is that vocabulary.
  assert.deepEqual(roleSpellingsOfNode(node), ['text', 'statictext']);
});

test('roleSpellingsOfNode reads a published kind even when it diverges from the type', () => {
  // Distinguishes kind-reading from type-only matching: a node whose `kind`
  // is NOT what resolveSnapshotRole({ type: type }) would derive must lead with the published
  // kind, with the retired spelling riding only as the window. A regression
  // to deriving the canonical spelling from `type` fails here even though the
  // window spelling rides along in both directions.
  assert.deepEqual(roleSpellingsOfNode({ ...bareNode('XCUIElementTypeButton'), kind: 'text' }), [
    'text',
    'button',
  ]);
});

test('roleSpellingsOfNode reuses resolveSnapshotRole for a node that predates kind publication', () => {
  // Fixtures that never route through `attachRefs` carry no `kind`; the reader
  // computes it with the SAME function that publishes it, not a second
  // normalization.
  assert.equal(
    roleSpellingsOfNode({ index: 0, ref: 'e1', type: 'android.widget.EditText' })[0],
    'text-field',
  );
  assert.equal(
    roleSpellingsOfNode({ index: 0, ref: 'e1' })[0],
    resolveSnapshotRole({ type: 'Element' }),
  );
});

test('a renamed leaf stays windowed on the node that carries it', () => {
  assert.deepEqual(roleSpellingsOfNode(bareNode('XCUIElementTypeStaticText')), [
    'text',
    'statictext',
  ]);
  assert.deepEqual(roleSpellingsOfNode(bareNode('android.widget.EditText')), [
    'text-field',
    'edittext',
  ]);
  assert.deepEqual(roleSpellingsOfNode(bareNode('android.widget.FrameLayout')), [
    'group',
    'framelayout',
  ]);
  assert.deepEqual(roleSpellingsOfNode(bareNode('XCUIElementTypeSearchField')), [
    'search',
    'searchfield',
  ]);
});

test('the window is node-scoped: sibling leaves of one coarse kind never alias each other', () => {
  // The nearest-negative that makes the window a window and not a widening:
  // `group` renames many leaves (`framelayout`, `linearlayout`, `viewgroup`,
  // …), and #3021 must not make `role=linearlayout` match a FrameLayout node.
  // Each node carries only ITS OWN retired spelling.
  assert.deepEqual(roleSpellingsOfNode(bareNode('android.widget.LinearLayout')), [
    'group',
    'linearlayout',
  ]);
  assert.ok(!roleSpellingsOfNode(bareNode('android.widget.FrameLayout')).includes('linearlayout'));
});

test('the context-coarse `textview` leaf stays windowed on both spellings that emitted it', () => {
  // `resolveSnapshotRole` answers `text-view` for the desktop/iOS spelling and `text`
  // for the Android class; both nodes carried the matchable leaf `textview`.
  assert.deepEqual(roleSpellingsOfNode(bareNode('XCUIElementTypeTextView')), [
    'text-view',
    'textview',
  ]);
  assert.deepEqual(roleSpellingsOfNode(bareNode('android.widget.TextView')), ['text', 'textview']);
});

test('AX-prefixed class types keep both released spellings beside their canonical kind', () => {
  // The macOS helper's `subrole ?? role` fallback emits raw `AX…` classes. A
  // recognized one now publishes its canonical kind, and the window keeps the
  // prefixed kind released before #3531 plus the AX-stripped recorded leaf.
  assert.deepEqual(roleSpellingsOfNode(bareNode('AXFloatingWindow')), [
    'window',
    'axfloatingwindow',
    'floatingwindow',
  ]);
  assert.deepEqual(roleSpellingsOfNode(bareNode('AXStaticText')), [
    'text',
    'axstatictext',
    'statictext',
  ]);
  // An unrecognized subrole with no AX role beside it keeps its escape spelling.
  assert.deepEqual(roleSpellingsOfNode(bareNode('AXUnknown')), ['axunknown', 'unknown']);
});

test('the window replays the owner normalizer for arbitrary custom class names', () => {
  // `normalizeType` took the last `.`/`/`-separated segment of any class, so a
  // released script could name a custom view class; the window rides that
  // owner's answer directly.
  // (resolveSnapshotRole keeps the full dotted spelling as the kind for a non-Android
  // class it does not recognize; the last-segment spelling windows beside it.)
  assert.deepEqual(roleSpellingsOfNode(bareNode('io.foo.app.MyButton')), [
    'io.foo.app.mybutton',
    'mybutton',
  ]);
});

test('a kind that equals its retired spellings carries no window entry', () => {
  // The nearest-negative for the window itself: `button` and an unrecognized
  // class are both the retired spelling and the kind, so the window adds
  // nothing and no vocabulary entry leaks in.
  assert.deepEqual(roleSpellingsOfNode(bareNode('XCUIElementTypeButton')), ['button']);
  assert.deepEqual(roleSpellingsOfNode(bareNode('com.example.RichEditor')), ['richeditor']);
});

test.each([
  ['XCUIElementTypeStaticText', ['text', 'statictext']],
  ['XCUIElementTypeButton', ['button']],
  ['android.widget.TextView', ['text', 'textview']],
  ['androidx.recyclerview.widget.RecyclerView', ['list', 'recyclerview']],
  ['com.google.android.material.textfield.TextInputEditText', ['text-field', 'textinputedittext']],
  ['AXWebArea', ['document', 'axwebarea', 'webarea']],
  ['AXUnknown', ['axunknown', 'unknown']],
  ['StaticText', ['text', 'statictext']],
  ['a.b/c', ['a.b/c', 'c']],
  ['SearchField', ['search', 'searchfield']],
])('the role window for %s is the kind, then each earlier spelling once', (type, spellings) => {
  assert.deepEqual(roleSpellingsOfNode(bareNode(type)), spellings);
});

test('isNodeEditable lets a published editable fact decide over the type', () => {
  const customView: SnapshotNode = { ...bareNode('com.example.RichEditor'), editable: true };
  const readOnlyField: SnapshotNode = { ...bareNode('android.widget.EditText'), editable: false };
  assert.equal(isNodeEditable(customView, 'android'), true);
  assert.equal(isNodeEditable(readOnlyField, 'android'), false);
});

test('isNodeEditable keeps the disabled refusal whatever the fact says', () => {
  const disabledField: SnapshotNode = {
    ...bareNode('android.widget.EditText'),
    editable: true,
    enabled: false,
  };
  assert.equal(isNodeEditable(disabledField, 'android'), false);
  assert.equal(isNodeEditable({ ...disabledField, editable: undefined }, 'android'), false);
});

test('isNodeEditable infers from the type when the fact is absent', () => {
  assert.equal(isNodeEditable(bareNode('android.widget.EditText'), 'android'), true);
  assert.equal(isNodeEditable(bareNode('com.example.RichEditor'), 'android'), false);
});
