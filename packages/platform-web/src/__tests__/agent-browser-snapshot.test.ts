import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';

import { attachRefs } from '@agent-device/kernel/snapshot';
import { resolveRecordedTarget } from '@agent-device/selectors';
import { normalizeAgentBrowserSnapshot } from '../agent-browser-snapshot.ts';

describe('normalizeAgentBrowserSnapshot', () => {
  test('keeps the ref and the states of an element the backend calls clickable, focusable or editable', async () => {
    const result = await normalizeAgentBrowserSnapshot({
      snapshot: [
        '- grid',
        '  - gridcell "Alpha" [selected, ref=e8] focusable [tabindex]',
        '- generic [ref=e2] clickable [cursor:pointer, onclick]',
        '  - StaticText "Open card"',
        '- generic [ref=e5] editable [contenteditable]: Draft text',
        '- row [ref=e6] clickable [cursor:pointer, onclick]',
      ].join('\n'),
      refs: {
        e2: { role: 'generic' },
        e5: { role: 'generic' },
        e6: { role: 'row' },
        e8: { name: 'Alpha', role: 'gridcell' },
      },
    });
    expect(
      result.nodes.map(({ ref, label, value, selected, parentIndex }) => ({
        ref,
        text: label ?? value,
        selected,
        parentIndex,
      })),
    ).toEqual([
      { ref: 'e8', text: 'Alpha', selected: true, parentIndex: undefined },
      { ref: 'e2', text: undefined, selected: undefined, parentIndex: undefined },
      { ref: undefined, text: 'Open card', selected: undefined, parentIndex: 1 },
      { ref: 'e5', text: 'Draft text', selected: undefined, parentIndex: undefined },
      { ref: 'e6', text: undefined, selected: undefined, parentIndex: undefined },
    ]);
  });

  describe('an element named by the text it shows', () => {
    // `snapshot -i` of agent-browser 0.39.0: a <label for>, a <label> around its checkbox, a <div>
    // around its button, a card, a clickable word that repeats a link, two cards alike, a label that
    // differs in case from its field, a focusable cell with a name of its own, and a <span> inside a
    // button. The backend reports the name `""` for an element it names by its text.
    const snapshot = [
      '- LabelText "Email" [ref=e1] clickable [cursor:pointer]',
      '- textbox "Email" [ref=e2]',
      '- LabelText "I agree" [ref=e3] clickable [cursor:pointer, onclick]',
      '  - checkbox "I agree" [checked=false, ref=e6]',
      '- generic "Reply" [ref=e4] clickable [cursor:pointer, onclick]',
      '  - button "Reply" [ref=e7]',
      '- generic "Open card" [ref=e5] clickable [cursor:pointer, onclick]',
      '- generic "Home" [ref=e8] clickable [cursor:pointer, onclick]',
      '- link "Home" [ref=e9]',
      '- generic "Same card" [ref=e10] clickable [cursor:pointer, onclick]',
      '- generic "Same card" [ref=e11] clickable [cursor:pointer, onclick]',
      '- LabelText "POST  CODE" [ref=e12] clickable [cursor:pointer]',
      '- textbox "Post code" [ref=e13]',
      '- gridcell "Alpha" [ref=e14] focusable [tabindex]',
      '- button "Alpha" [ref=e15]',
      '- button "Save" [ref=e16]',
      '  - generic "SAVE" [ref=e17] clickable [cursor:pointer]',
    ].join('\n');
    const unnamed = ['e1', 'e3', 'e4', 'e5', 'e8', 'e10', 'e11', 'e12', 'e17'];
    const refs = {
      ...Object.fromEntries(unnamed.map((ref) => [ref, { name: '' }])),
      e14: { name: 'Alpha', role: 'gridcell' },
    };
    const rect = { x: 0, y: 0, width: 200, height: 20 };

    async function capture() {
      const { nodes } = await normalizeAgentBrowserSnapshot(
        { snapshot, refs },
        {
          details: async (shown) => new Map(shown.map((ref) => [ref, { rect }])),
          frameContentInsets: async () => new Map(),
        },
      );
      return nodes;
    }

    /** The ref an action on `selector` goes to, or why there is none. */
    async function target(selector: string, requireRect = true): Promise<string | undefined> {
      const nodes = attachRefs(await capture(), 'backend-issued');
      const policy = { platform: 'web', requireRect, ambiguity: 'fail-closed' } as const;
      const outcome = resolveRecordedTarget(selector, nodes, policy);
      return outcome.kind === 'resolved' ? outcome.winner.ref : outcome.reason;
    }

    test.each([
      ['Email', 'e2'],
      ['I agree', 'e6'],
      ['Reply', 'e7'],
      ['Home', 'e9'],
      ['Open card', 'e5'],
      ['Same card', 'ambiguous'],
      ['Post code', 'e13'],
      ['Save', 'e16'],
    ])('leaves the name "%s" to a control that has it', async (name, ref) => {
      expect(await target(`label="${name}"`)).toBe(ref);
      expect(await target(`text="${name}"`)).toBe(ref);
    });

    test('is not an element with an accessible name of its own', async () => {
      expect(await target('role="gridcell" label="Alpha"')).toBe('e14');
      expect(await target('role="button" label="Alpha"')).toBe('e15');
    });

    test('keeps its ref, and its text when nothing else reports it', async () => {
      const shown = (await capture()).map((node) => [node.ref, node.label, node.value]);
      expect(shown).toEqual([
        ['e1', undefined, undefined],
        ['e2', 'Email', undefined],
        ['e3', undefined, undefined],
        ['e6', 'I agree', undefined],
        ['e4', undefined, undefined],
        [undefined, undefined, 'Reply'],
        ['e7', 'Reply', undefined],
        ['e5', 'Open card', undefined],
        ['e8', undefined, undefined],
        [undefined, undefined, 'Home'],
        ['e9', 'Home', undefined],
        ['e10', 'Same card', undefined],
        ['e11', 'Same card', undefined],
        ['e12', undefined, undefined],
        ['e13', 'Post code', undefined],
        ['e14', 'Alpha', undefined],
        ['e15', 'Alpha', undefined],
        ['e16', 'Save', undefined],
        ['e17', undefined, undefined],
      ]);
      // A read looks at the lines without a ref as well.
      for (const [name, ref] of [
        ['Email', 'e2'],
        ['Post code', 'e13'],
        ['Save', 'e16'],
      ]) {
        expect(await target(`text="${name}"`, false)).toBe(ref);
      }
    });
  });

  test('reports the text of a button once when a clickable element inside it shows it', async () => {
    // A full snapshot prints the text on its own line.
    const result = await normalizeAgentBrowserSnapshot({
      snapshot: [
        '- button "Save" [ref=e1]',
        '  - generic [ref=e2] clickable [cursor:pointer, onclick]',
        '    - StaticText "Save "',
      ].join('\n'),
      refs: { e1: { name: 'Save', role: 'button' }, e2: { name: '', role: 'generic' } },
    });
    expect(result.nodes.map(({ ref, label, value }) => [ref, label, value])).toEqual([
      ['e1', 'Save', undefined],
      ['e2', undefined, undefined],
    ]);
  });

  test('compares names as the selector engine does', async () => {
    const table = path.resolve(
      import.meta.dirname,
      '../../../../contracts/fixtures/selector-text-normalization.json',
    );
    const cases = JSON.parse(fs.readFileSync(table, 'utf8')) as {
      name: string;
      input: string;
      normalized: string;
    }[];
    const named = cases.filter(({ normalized }) => normalized !== '');
    expect(named).not.toEqual([]);
    for (const { name, input, normalized } of named) {
      const { nodes } = await normalizeAgentBrowserSnapshot({
        snapshot: `- generic "${normalized}" [ref=e1] clickable [cursor:pointer]`,
        refs: { e1: { name: '' }, e2: { name: input, role: 'button' } },
      });
      expect(nodes[0]?.label, name).toBeUndefined();
    }
  });

  test('keeps a tab in the text of an element that leaves its name to a control', async () => {
    const result = await normalizeAgentBrowserSnapshot({
      snapshot: [
        '- generic "Total\t12" [ref=e1] clickable [cursor:pointer]',
        '- button "Total 12" [ref=e2]',
      ].join('\n'),
      refs: { e1: { name: '' }, e2: { name: 'Total 12' } },
    });
    expect(result.nodes.map(({ label, value }) => label ?? value)).toEqual([
      undefined,
      'Total\t12',
      'Total 12',
    ]);
  });

  test('reads no ref and no reason from page text that looks like one', async () => {
    const result = await normalizeAgentBrowserSnapshot({
      snapshot: [
        'see [ref=e9] note [1]',
        '- paragraph: see [ref=e9] note [1]',
        '- paragraph: see [ref=e9] clickable [1]',
        '- textbox "Note" [ref=e1]: [x] clickable [y]',
        '- button "Note" [ref=e2]',
      ].join('\n'),
      refs: {},
    });
    expect(result.nodes.map(({ ref, label, value }) => [ref, label, value])).toEqual([
      [undefined, undefined, 'see [ref=e9] note [1]'],
      [undefined, undefined, 'see [ref=e9] clickable [1]'],
      ['e1', 'Note', '[x] clickable [y]'],
      ['e2', 'Note', undefined],
    ]);
  });

  test('reads only explicit checked states from the ref annotation', async () => {
    const result = await normalizeAgentBrowserSnapshot({
      snapshot: [
        '- radio "Day" [checked=true, ref=e2]',
        '- radio "Night" [checked=false, ref=e3]',
        '- checkbox "All" [checked=mixed, disabled, ref=e5]',
        '- switch "Alerts" [checked=true, ref=e6]',
        '- menuitemradio "Compact" [checked=false, ref=e7]',
        '- menuitemcheckbox "Folders" [checked=mixed, ref=e8]',
        '- button "Try [checked=true, ref=e1]" [ref=e9]',
        '- textbox "Input" [ref=e10]: [checked=false, ref=e11]',
        '- checkbox "Unknown" [ref=e12]',
        '- link "Docs" [ref=e13, url=https://example.org/?q=a,checked=true]',
      ].join('\n'),
    });

    expect(result.nodes.map((node) => node.checked)).toEqual([
      true,
      false,
      'mixed',
      true,
      false,
      'mixed',
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  test('marks nodes disabled from the [disabled] text annotation', async () => {
    const result = await normalizeAgentBrowserSnapshot({
      snapshot: [
        '- generic',
        '  - button "Enabled Button" [ref=e1]',
        '  - button "Disabled Button" [disabled, ref=e2]',
        '  - link "Aria Disabled" [disabled, ref=e3]',
      ].join('\n'),
      refs: {
        e1: { name: 'Enabled Button', role: 'button' },
        e2: { name: 'Disabled Button', role: 'button' },
        e3: { name: 'Aria Disabled', role: 'link' },
      },
    });

    expect(result.nodes.map((node) => node.enabled)).toEqual([undefined, false, false]);
  });

  test('does not read disabled from bracket-like text inside labels', async () => {
    const result = await normalizeAgentBrowserSnapshot({
      snapshot: '  - button "Shows [disabled] in its label" [ref=e1]',
      refs: { e1: { name: 'Shows [disabled] in its label', role: 'button' } },
    });

    expect(result.nodes[0]?.enabled).toBeUndefined();
    expect(result.nodes[0]?.label).toBe('Shows [disabled] in its label');
  });

  test('does not read disabled from a trailing value outside the annotation group', async () => {
    const result = await normalizeAgentBrowserSnapshot({
      snapshot: '  - textbox "Status" [ref=e1]: [disabled, ref=e9]',
      refs: { e1: { name: 'Status', role: 'textbox' } },
    });

    expect(result.nodes[0]?.enabled).toBeUndefined();
    expect(result.nodes[0]?.value).toBe('[disabled, ref=e9]');
  });

  test('does not read disabled from a label that embeds a ref-shaped annotation', async () => {
    const result = await normalizeAgentBrowserSnapshot({
      snapshot: '  - button "Shows [disabled, ref=e1]" [ref=e1]',
      refs: { e1: { name: 'Shows [disabled, ref=e1]', role: 'button' } },
    });

    expect(result.nodes[0]?.enabled).toBeUndefined();
    expect(result.nodes[0]?.label).toBe('Shows [disabled, ref=e1]');
  });

  test('metadata enabled still wins over the text annotation', async () => {
    const result = await normalizeAgentBrowserSnapshot({
      snapshot: '  - button "Odd" [disabled, ref=e1]',
      refs: { e1: { name: 'Odd', role: 'button', enabled: true } },
    });

    expect(result.nodes[0]?.enabled).toBe(true);
  });

  test('preserves the backend ref so the displayed ref is the actionable one', async () => {
    // agent-browser mints refs in tree order and skips non-interactive nodes
    // (the leading `generic` container never gets a ref), so the refs are NOT dense:
    //   e1 = generic  (skipped here, no ref on it)
    //   e2 = username textbox
    //   e3 = passcode textbox   <-- agent presses @e3 expecting username
    //   e4 = sign-in button
    // The username textbox is the 2nd NODE in the snapshot but its backend ref is e2.
    // If agent-device re-mints dense positional refs, the snapshot would show the
    // username as @e2 while the passcode (node 3) shows @e3 — and an agent that
    // reads "@e3 = passcode" would land in the passcode field when it meant the
    // username, because the backend's own e3 resolves to a different element.
    // Preserving the backend ref keeps display ref == actionable ref.
    const result = await normalizeAgentBrowserSnapshot({
      snapshot: [
        '- textbox "Username" [ref=e2]',
        '- textbox "Passcode" [ref=e3]',
        '- button "Sign in" [ref=e4]',
      ].join('\n'),
      refs: {
        e2: { role: 'textbox', name: 'Username' },
        e3: { role: 'textbox', name: 'Passcode' },
        e4: { role: 'button', name: 'Sign in' },
      },
    });

    expect(result.nodes.map((node) => node.label)).toEqual(['Username', 'Passcode', 'Sign in']);
    expect(result.nodes.map((node) => node.ref)).toEqual(['e2', 'e3', 'e4']);
  });
});
