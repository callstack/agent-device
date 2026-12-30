export type RunnerResponsePayload = {
  ok?: unknown;
  error?: {
    code?: unknown;
    message?: unknown;
    hint?: unknown;
    dismissControls?: unknown;
    alertTitle?: unknown;
    alertButtons?: unknown;
    barTitleBefore?: unknown;
    barTitleAfter?: unknown;
    expected?: unknown;
    actual?: unknown;
    before?: unknown;
  };
  data?: unknown;
};

/**
 * One entry of `details.dismissControls`: a control the caller may press to leave the screen an iOS
 * `back` could not, such as a full-screen modal's Close button. `selector` presses it without a new
 * snapshot. It is a selector, not a ref: back is a mutation, so it expires the session's ref frame
 * before it swipes (ADR 0014), and the runner reads no snapshot tree to mint refs from.
 */
type BackDismissControl = Readonly<{ selector: string; label: string; identifier?: string }>;

/**
 * The dismiss controls the runner names on a `BACK_SWIPE_NO_CHANGE` refusal, each with its selector.
 * The runner's `pressBy` names the attribute no other button shares. Both forms carry `role=button`,
 * which scopes the match to the buttons the runner checked, and resolves through the snapshot tree:
 * `identifier` becomes `role=button id="…"`, and `label` becomes `role=button label="…"`. Other codes, and entries that are not
 * `{ label, identifier?, pressBy }` objects, publish nothing.
 */
export function readBackDismissControls(
  runnerErrorCode: string | undefined,
  error: RunnerResponsePayload['error'],
): BackDismissControl[] {
  if (runnerErrorCode !== 'BACK_SWIPE_NO_CHANGE') return [];
  const entries = error?.dismissControls;
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((entry: unknown): BackDismissControl[] => {
    if (typeof entry !== 'object' || entry === null) return [];
    const { label, identifier, pressBy } = entry as {
      label?: unknown;
      identifier?: unknown;
      pressBy?: unknown;
    };
    if (typeof label !== 'string') return [];
    const id = typeof identifier === 'string' && identifier.length > 0 ? identifier : undefined;
    const selector =
      pressBy === 'identifier' && id !== undefined
        ? `role=button id=${JSON.stringify(id)}`
        : pressBy === 'label' && label.length > 0
          ? `role=button label=${JSON.stringify(label)}`
          : undefined;
    if (selector === undefined) return [];
    return [{ selector, label, ...(id === undefined ? {} : { identifier: id }) }];
  });
}

/**
 * The alert a refused `accept` or `dismiss` saw: its title and its enabled buttons' labels, which
 * `--label` takes verbatim. Other codes publish nothing.
 */
export function readAlertChoiceRefusal(
  runnerErrorCode: string | undefined,
  error: RunnerResponsePayload['error'],
): Readonly<{ alertTitle?: string; alertButtons?: string[] }> {
  if (
    runnerErrorCode !== 'ALERT_BUTTON_NOT_FOUND' &&
    runnerErrorCode !== 'ALERT_BUTTON_AMBIGUOUS'
  ) {
    return {};
  }
  const title = error?.alertTitle;
  const buttons = error?.alertButtons;
  return {
    ...(typeof title === 'string' ? { alertTitle: title } : {}),
    ...(Array.isArray(buttons)
      ? { alertButtons: buttons.filter((label): label is string => typeof label === 'string') }
      : {}),
  };
}

/**
 * The navigation bar title before and after an iOS `back` tap, when that title was the only change
 * the runner saw. A screen that refuses to close can retitle its bar too, so the outcome stays
 * unknown. Other codes, and a pair with a missing title, publish nothing.
 */
export function readBackBarTitles(
  runnerErrorCode: string | undefined,
  error: RunnerResponsePayload['error'],
  scrubText: (text: string) => string,
): Readonly<{ barTitleBefore?: string; barTitleAfter?: string }> {
  if (runnerErrorCode !== 'BACK_SWIPE_UNVERIFIED') return {};
  const before = error?.barTitleBefore;
  const after = error?.barTitleAfter;
  if (typeof before !== 'string' || typeof after !== 'string') return {};
  return { barTitleBefore: scrubText(before), barTitleAfter: scrubText(after) };
}

/**
 * The requested text, settled read-back value, and pre-entry value on an iOS replacement
 * `TEXT_ENTRY_MISMATCH` for a readable field. Other codes, and incomplete triples, publish
 * nothing.
 */
export function readTextEntryMismatchDetails(
  runnerErrorCode: string | undefined,
  error: RunnerResponsePayload['error'],
  scrubText: (text: string) => string,
): Readonly<{ expected?: string; actual?: string; before?: string }> {
  if (runnerErrorCode !== 'TEXT_ENTRY_MISMATCH') {
    return {};
  }
  const expected = error?.expected;
  const actual = error?.actual;
  const before = error?.before;
  if (typeof expected !== 'string' || typeof actual !== 'string' || typeof before !== 'string') {
    return {};
  }
  return {
    expected: scrubText(expected),
    actual: scrubText(actual),
    before: scrubText(before),
  };
}

/** The refusal hint once dismiss controls are known; the runner's own hint otherwise. */
export function backDismissHint(controls: readonly BackDismissControl[]): string | undefined {
  const [only] = controls;
  if (only === undefined) return undefined;
  return controls.length === 1
    ? `Press '${only.selector}' to dismiss this screen; back only pops the navigation stack.`
    : 'Press one of details.dismissControls by its selector to dismiss this screen; back only pops the navigation stack.';
}
