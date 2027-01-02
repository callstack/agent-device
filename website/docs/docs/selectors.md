---
title: Selectors
---

Target an element by what it says or is, instead of a snapshot ref. Use `find` to search by text,
label, value, role, or id, or pass a selector expression to any command that takes a target.

```bash
agent-device find "Settings" click
agent-device find text "Sign In" click
agent-device find label "Email" fill "user@example.com"
agent-device find value "Search" click
agent-device type "query"
agent-device find role button click
agent-device find id "com.example:id/login" click
agent-device find "Follow" list
```

## Find an element

`find <query> [action]` and `find <locator> <query> [action] [value]` take an optional locator
(`text`, `label`, `value`, `role`, or `id`), the query, and an optional action; the action defaults to
`click`. Without a locator it searches labels, values, and ids. Text
matches ignore case, and a field containing the query matches too; an exact match wins over a
partial one.

Actions:

- `click` (default; `press` and `tap` are aliases)
- `list`
- `focus`
- `fill <text>`
- `type <text>`
- `exists`
- `wait [timeoutMs]`
- `get text`, `get attrs`

Extra arguments after an action return `INVALID_ARGS` before dispatch. For example,
`find "Save" click list` sends no click. Only `fill` and `type` combine multiple words into a text value.

`list` is read-only: it returns every match with its `@ref` and never taps, so use it to inspect
matches before you act. `find` has no `longpress` or `swipe` action; run `list`, then run the gesture
on the ref you picked, for example `longpress @e14`.

When more than one element matches, the actions that bind one element (`click`, `focus`, `fill`,
`type`, `get attrs`) reject the query and list the candidates. This applies to text
queries and selector expressions alike. `exists` and `wait` only ask whether something matches, so
they accept any match, and `list` returns every match. `get text` answers when all matches show the
same text, and rejects the query when the texts differ, are empty, or are cut off. Add
`--first` or `--last` to pick a match by position instead.

```bash
agent-device find "Follow" click --first
agent-device find "Follow" get text --last
```

A read-only `find` that prints a ref (`get text`, `get attrs`, `list`) publishes only the refs it
returns, so it ends the earlier snapshot's refs. A later `get` or `wait` on one of those older refs
fails with `error.details.reason: ref_not_issued` instead of reading whichever element now has that
number. Use a ref the `find` printed, or run `snapshot -i` again.

Tips:

- `find role <value>` and the `role=` selector key use the same role names that snapshots show. See
  [Structured node fields](/docs/snapshots#structured-node-fields---json).
- Use `find ... wait <timeoutMs>` to wait for an element to appear.
- Pair `find` with a scoped snapshot (`snapshot -s "<label>"`) for speed.
- [Android] If the matched node is not hittable, agent-device clicks or focuses the nearest hittable ancestor.
- `find ... focus` and `find ... type` aim at a text field. If the match is a field or sits inside one, that field is the target, even when it is not hittable or has other fields beside it. Otherwise the target is the one enabled on-screen field inside the match.
  - Several enabled on-screen fields inside the match refuse with `AMBIGUOUS_MATCH` and the field candidates.
  - A disabled target refuses with `COMMAND_FAILED` and reason `target_disabled`. This includes a match whose only on-screen fields are disabled.
  - A match or field covered by another visible element refuses with `COMMAND_FAILED` and reason `target_covered`.
  - On iOS 27, a sheet with nested navigation can report two empty floating toolbar containers. A focused editable field in the aligned form remains usable even without a navigation bar. When the snapshot links both containers to the same navigation bar and aligned form, their controls remain usable even without focus. If a sibling scroll view makes ownership ambiguous, those other controls stay blocked. A separate overlay at the target point still blocks the action.
  - A target outside the screen refuses with `COMMAND_FAILED` and reason `offscreen_ref`, as `click @ref` does. `find` prefers an on-screen match, so this happens only when the chosen target is off screen.
  - A target that still reports `hittable: false` is focused, and the response adds `targetHittable: false` and a `hint`, as `press`, `click`, and `fill` do.
  - Web text boxes are not recognized as text fields, so a web match keeps its own aim.
- Use `fill` to find a field and replace its text in one step. To append to the text in the focused field, use `click` or `press`, then `type`.

## Selector syntax

With `press`, `click`, and `longpress`, pass visible text as one argument. For example,
`agent-device press "Sign in"` matches the same elements as `agent-device press 'text="Sign in"'`.
Boolean keys such as `Hidden` and valid `key=value` terms keep their selector meaning. Text that
contains `=` or `||`, looks like a `@ref`, or is two numbers such as `10 20` (read as a point) is refused. To match such words literally, use
`text="..."`, for example `agent-device press 'text="Hidden"'`.
If more than one actionable element matches, the command refuses before dispatch. Use a current
`@ref` or a more specific selector to choose the target.

On iOS, the app and its back button can share a label. When they match on one ancestor chain,
`press`, `click`, `fill`, and `longpress` ignore the non-hittable `UIApplication` root when choosing
the control. For example, `press 'label="Settings"'` can select the Settings back button.
Two separate buttons with that label still give `AMBIGUOUS_MATCH`.

A selector expression is one or more terms separated by spaces, and an element must match every
term. A term is `key=value`, or a boolean key alone, which means `key=true`: `role=switch checked`
is `role=switch checked=true`. `agent-device help selectors` prints this syntax.

These commands take a selector:

- `press`, `click`, `fill`, `longpress`, `hover`, `get`, `is`, and `wait`, as the target
- `gesture drag`, as its source and destination
- `gesture pinch`, as the element to pinch
- `find`, as its query
- `scroll --until` and `screenshot --crop-on`, as the flag value

```bash
agent-device press 'role=button label="Continue"'
agent-device fill 'label="Email" editable=true' "qa@example.com"
agent-device wait 'id="checkout-total"' 5000
agent-device press 'id="submit" || label="Submit order"'
agent-device find 'role=button label="Follow"' list
```

Text keys:

| Key           | Matches                                                                            |
| ------------- | ---------------------------------------------------------------------------------- |
| `id`          | The element's identifier (test ID, resource ID, accessibility identifier)          |
| `label`       | The accessibility label                                                            |
| `value`       | The accessibility value                                                            |
| `text`        | The first non-empty of label, value, and identifier                                |
| `role`        | The role shown in brackets in snapshot output (`button`, `text-field`, `switch`, …) |
| `appname`     | The owning app's name                                                              |
| `windowtitle` | The owning window's title                                                          |

Not every snapshot reports `appname` and `windowtitle`; `agent-device help selectors` lists the
ones that do.

Text values match the whole field, ignoring case and extra whitespace: `label="sign in"` matches
`Sign In` but not `Sign In Now`. For partial matches, use `find text "<text>" list`.

On web, `agent-device click id=reply-beta` targets a button such as
`<button data-testid="reply-beta">Reply</button>`. Web snapshots with bounds use
`data-testid` as the identifier. DOM `id` values can change on reload and are ignored.
For reads that skip bounds, such as `get attrs`, use a label or a current ref.

On iOS, `role=cell` or `role=button` with a single `label` falls back to descendant title text (and button labels for `role=cell`) on the nearest matching-role container without its own label.

On Android, `id=` matches the element's full resource-id, which keeps its `pkg:id/name` form for
native XML ids, while a React Native `testID` arrives bare (`id="login"`). A Jetpack Compose
`Modifier.testTag` is exposed to agent-device only when the app sets
`semantics { testTagsAsResourceId = true }`; then `id="<tag>"` matches it.

Boolean keys: `visible`, `hidden`, `editable`, `selected`, `checked`, `focused`, `enabled`, `hittable`. Write
`visible=true` or `visible=false`; a bare `visible` means `visible=true`.

`checked` (and `is checked`) reads the state of a checkable control (switch, checkbox, radio, or checkable menu item).
`checked=true` matches only an explicitly checked control and `checked=false` only an explicitly
unchecked one. A `mixed` state and a control with no checked state match neither.
Web snapshots show `[checked]`, `[unchecked]`, or `[mixed]` when the browser reports the state.
`get attrs` returns `checked` as `true`, `false`, or `"mixed"`, respectively.

`editable` (and `is editable`) uses the node's native `editable` fact when the snapshot carries one,
so a custom text view can match and a read-only field cannot. Without the fact it is inferred from
the element type. A disabled element is never editable.

Quoting and alternatives:

- Quote values that contain spaces, with double or single quotes: `label="Sign in"`. Escape a quote
  inside a value with a backslash: `label="Say \"hi\""`.
- Wrap the whole expression in single quotes in the shell so it reaches agent-device as one
  argument.
- Separate alternatives with `||`. agent-device tries them left to right and uses the first one
  that resolves.
- Keys are case-insensitive. Commands that take a target reject an unknown key, such as
  `button="Save"`; write `role=button label="Save"` instead.

## Response shape (click)

`find "<query>" click --json` returns metadata for the element it matched, taken from the resolved snapshot node:

```json
{
  "ref": "@e3",
  "locator": "any",
  "query": "Sign In",
  "x": 195,
  "y": 422
}
```

- `ref` — snapshot ref of the matched (or nearest hittable ancestor) element.
- `locator` — the locator used (`any`, `text`, `label`, `value`, `role`, `id`).
- `query` — the search term as provided.
- `x`, `y` — tap coordinates derived from the matched element's rect center.
