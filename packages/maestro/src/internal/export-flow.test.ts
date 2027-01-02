import { parseAllDocuments } from 'yaml';
import { describe, expect, test, vi } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import { executeMaestroProgram, makePort } from './__tests__/runtime-port-fixtures.ts';
import { parseMaestroProgram } from './program-ir-parser.ts';
import {
  exportReplayActionsToMaestro,
  inspectMaestroFlow,
  MAESTRO_SELECTOR_PROJECTION,
} from '../index.ts';
import { parseReplayScriptDetailed, readReplayScriptMetadata } from '@agent-device/ad-script';
import { projectSelectorExpression } from '@agent-device/selectors';

describe('exportReplayScriptToMaestro', () => {
  test('exports app launch, selectors, input, keyboard, assertions, and screenshots', () => {
    const result = exportReplayScriptToMaestro(`env USER="Ada"
context platform=ios target=mobile
open com.example.app --relaunch
click id="email"
fill id="email" "ada@example.com"
keyboard dismiss
find text "Continue" exists
screenshot "./artifacts/checkout"
`);

    const docs = parseYamlDocs(result.yaml);
    expect(() => inspectMaestroFlow(result.yaml, 'export.yaml')).not.toThrow();
    expect(docs).toEqual([
      { appId: 'com.example.app', env: { USER: 'Ada' } },
      [
        { launchApp: { appId: 'com.example.app', stopApp: true } },
        { tapOn: { id: 'email' } },
        { tapOn: { id: 'email' } },
        { inputText: 'ada@example.com' },
        'hideKeyboard',
        { assertVisible: 'Continue' },
        { takeScreenshot: './artifacts/checkout' },
      ],
    ]);
    expect(result.warnings).toEqual([
      {
        line: 5,
        action: 'fill id="email"',
        message:
          'fill exports as tapOn + inputText; Maestro may append text instead of replacing existing field contents',
      },
    ]);
  });

  test('joins all type arguments and preserves spaces inside quoted text', () => {
    const result = exportReplayScriptToMaestro(`type Buy oat milk
type "New York" "City  Hall"
`);

    expect(parseYamlDocs(result.yaml)).toEqual([
      [{ inputText: 'Buy oat milk' }, { inputText: 'New York City  Hall' }],
    ]);
  });

  test('warns on each lost typing delay without repeating the input in the warning', () => {
    const script = `# Sign in
type 428193 --delay-ms 50
fill id="city" "New York" --delay-ms 90
`;
    const result = exportReplayScriptToMaestro(script);
    const plain = exportReplayScriptToMaestro(script.replaceAll(/ --delay-ms \d+/g, ''));

    expect(result.yaml).toBe(plain.yaml);
    expect(result.warnings).toEqual([
      {
        line: 2,
        action: 'type --delay-ms 50',
        message: 'Maestro export cannot preserve type --delay-ms 50',
      },
      ...plain.warnings,
      {
        line: 3,
        action: 'fill --delay-ms 90',
        message: 'Maestro export cannot preserve fill --delay-ms 90',
      },
    ]);
  });

  test.each([
    ['fill id="pin" "136849"', 'fill id="pin"'],
    ['fill Pin "136849"', 'fill Pin'],
    ['fill 10 20 "136849"', 'fill 10 20'],
    ['type "136849" --delay-ms 50', 'type --delay-ms 50'],
    ['fill @e3 "136849"', 'line 1 (fill @e3):'],
    ['fill @e3 "Pin" "136849"', 'line 1 (fill @e3):'],
    ['fill "136849"', 'line 1 (fill):'],
    ['fill "@136849"', 'line 1 (fill):'],
    ['fill "visible=136849"', 'line 1 (fill):'],
    ['fill "" "136849"', 'line 1 (fill):'],
    ['fill 10 "136849"', 'fill "" exports as tapOn + eraseText'],
    ['fill id="pin" ""', 'fill id="pin"'],
    ['type"136849"', 'line 1 (type): type has no Maestro equivalent'],
    ['type"my 136849"', 'line 1 (type):'],
    ['fill"@e3" 136849 x', 'line 1 (fill):'],
    ['type"136849 "x', 'line 1 (type): unclosed'],
    ['fill 10 "" "136849"', 'line 1 (fill):'],
    ['find text "Pin" fill "136849"', 'line 1 (find text Pin fill):'],
    ['find "Pin" TYPE "136849"', 'line 1 (find Pin TYPE):'],
    ['find text Sign In fill "136849"', 'line 1 (find text Sign In fill):'],
    ['find text fill "136849"', 'line 1 (find text fill):'],
    ['fill id=pin "136849', 'line 1 (fill):'],
    [String.raw`type "136849\s"`, 'line 1 (type):'],
  ])('names the step of %s without its typed text', (step, label) => {
    const diagnostics = JSON.stringify(readExportDiagnostics(step));

    expect(diagnostics).toContain(JSON.stringify(label).slice(1, -1));
    expect(diagnostics).not.toContain('136849');
  });

  test('adds no timing warning for a zero delay or an empty fill', () => {
    const result = exportReplayScriptToMaestro(`type hello --delay-ms 0
fill 10 20 "" --delay-ms 50
`);
    const plain = exportReplayScriptToMaestro('type hello\nfill 10 20 ""\n');
    expect(result).toEqual(plain);
  });

  test('rejects a type step without text', () => {
    expect(() => exportReplayScriptToMaestro('type\n')).toThrowError(
      expect.objectContaining({
        code: 'INVALID_ARGS',
        message: expect.stringContaining('type requires text'),
      }),
    );
  });

  test('preserves trailing blank lines in both the config and the last command', () => {
    const result = exportReplayScriptToMaestro(String.raw`env NOTE="First\n\n"
type "Draft\n\n"
`);

    expect(parseYamlDocs(result.yaml)).toEqual([
      { env: { NOTE: 'First\n\n' } },
      [{ inputText: 'Draft\n\n' }],
    ]);
  });

  test('preserves whitespace-only input in a command-only flow', () => {
    const result = exportReplayScriptToMaestro(String.raw`type "   \n"`);

    expect(parseYamlDocs(result.yaml)).toEqual([[{ inputText: '   \n' }]]);
  });

  test('keeps a single space on its own line in long text', () => {
    const text = 'A long first paragraph in an editable note.\n \nNext paragraph.';
    const result = exportReplayScriptToMaestro(`type ${JSON.stringify(text)}`);

    expect(parseYamlDocs(result.yaml)).toEqual([[{ inputText: text }]]);
  });

  test('replays exported literal and variable text as recorded', async () => {
    const text = 'cost \\${amount} for ${USER}';
    const { yaml } = exportReplayScriptToMaestro(`env USER="Ada"\ntype ${JSON.stringify(text)}\n`);
    const execute = vi.fn(async () => ({}));

    await executeMaestroProgram(parseMaestroProgram(yaml), makePort({ execute }));

    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        command: expect.objectContaining({ text: 'cost ${amount} for Ada' }),
      }),
    );
  });

  test('exports each app target when a script switches apps and returns', () => {
    const result = exportReplayScriptToMaestro(`open com.example.shop
open com.example.auth
open com.example.shop
`);

    expect(() => inspectMaestroFlow(result.yaml, 'apps.yaml')).not.toThrow();
    expect(parseYamlDocs(result.yaml)).toEqual([
      { appId: 'com.example.shop' },
      [
        { launchApp: { appId: 'com.example.shop' } },
        { launchApp: { appId: 'com.example.auth' } },
        { launchApp: { appId: 'com.example.shop' } },
      ],
    ]);
    expect(result.warnings).toEqual([]);
  });

  test('exports the empty-fill clear as eraseText, never a vacuous inputText', () => {
    // `fill <target> ""` is the clear-field primitive (#2063); Maestro's `inputText: ""` types
    // nothing, so the recorded clear must become its clear verb.
    const result = exportReplayScriptToMaestro(`context platform=ios target=mobile
open com.example.app
fill id="email" ""
`);

    const docs = parseYamlDocs(result.yaml);
    expect(docs[1]).toEqual([
      { launchApp: { appId: 'com.example.app' } },
      { tapOn: { id: 'email' } },
      'eraseText',
    ]);
    expect(result.warnings).toEqual([
      {
        line: 3,
        action: 'fill id="email"',
        message:
          'fill "" exports as tapOn + eraseText; Maestro erases at most its 50-character default',
      },
    ]);
  });

  test('exports coordinate fill as a point tap and the complete text', () => {
    const result = exportReplayScriptToMaestro(`fill 100 200 "hello"
fill 100 200 ""
`);

    const tapOn = { point: '100,200' };
    expect(parseYamlDocs(result.yaml)).toEqual([
      [{ tapOn }, { inputText: 'hello' }, { tapOn }, 'eraseText'],
    ]);
  });

  test('exports coordinate gestures and sleep waits with warnings', () => {
    const result = exportReplayScriptToMaestro(`open com.example.app
click 120 240
swipe 200 700 200 200 --count 2
wait 500
`);

    expect(parseYamlDocs(result.yaml)).toEqual([
      { appId: 'com.example.app' },
      [
        { launchApp: { appId: 'com.example.app' } },
        { tapOn: { point: '120,240' } },
        { swipe: { start: '200,700', end: '200,200', duration: 100 } },
        { swipe: { start: '200,700', end: '200,200', duration: 100 } },
        { waitForAnimationToEnd: { timeout: 500 } },
      ],
    ]);
    expect(result.warnings).toEqual([
      {
        line: 4,
        action: 'wait 500',
        message:
          'wait <ms> exports as waitForAnimationToEnd and may return before the full duration',
      },
    ]);
  });

  test('exports wait stable as waitForAnimationToEnd and text or selector waits with their timeouts', () => {
    const result = exportReplayScriptToMaestro(`open com.example.app
wait stable
wait stable 500 3000
wait text "Ready" 2000
wait 'id="done"' 4000
wait id="save" enabled=true 25000
wait text Sign in 2000
wait text 0042
wait text 0042 2500
`);

    expect(parseYamlDocs(result.yaml)).toEqual([
      { appId: 'com.example.app' },
      [
        { launchApp: { appId: 'com.example.app' } },
        'waitForAnimationToEnd',
        { waitForAnimationToEnd: { timeout: 3000 } },
        { extendedWaitUntil: { visible: 'Ready', timeout: 2000 } },
        { extendedWaitUntil: { visible: { id: 'done' }, timeout: 4000 } },
        { extendedWaitUntil: { visible: { id: 'save', enabled: true }, timeout: 25000 } },
        { extendedWaitUntil: { visible: 'Sign in', timeout: 2000 } },
        { extendedWaitUntil: { visible: '0042', timeout: 17000 } },
        { extendedWaitUntil: { visible: '0042', timeout: 2500 } },
      ],
    ]);
    const stableWarning =
      'wait stable exports as waitForAnimationToEnd, which uses its own screen-stability threshold instead of the quiet window';
    expect(result.warnings).toEqual([
      { line: 2, action: 'wait stable', message: stableWarning },
      { line: 3, action: 'wait stable 500 3000', message: stableWarning },
    ]);
  });

  test('rejects wait forms that have no on-screen text to wait for', () => {
    const run = () =>
      exportReplayScriptToMaestro(`open com.example.app
wait @e3
wait text
wait stable 500 junk
wait visible label="Save" 25000
`);
    expect(run).toThrowError(AppError);
    expect(run).toThrowError('line 2 (wait @e3): wait @ref names a session-local ref');
    expect(run).toThrowError('line 3 (wait text): wait text requires the text to wait for');
    expect(run).toThrowError(
      'line 4 (wait stable 500 junk): wait stable takes at most a numeric quietMs and timeoutMs',
    );
    // The whole selector reaches the projection, which refuses `visible`; it never exports as text.
    expect(run).toThrowError(
      'line 5 (wait visible label="Save" 25000): wait selector is not Maestro-compatible',
    );
  });

  test('warns when wait scope cannot be exported and preserves the timeout', () => {
    const result = exportReplayScriptToMaestro(`open com.example.app
wait text "Saved" 3000 --scope Cart
wait 'id="save"' 4000 --scope Cart
`);

    expect(parseYamlDocs(result.yaml)[1]).toEqual([
      { launchApp: { appId: 'com.example.app' } },
      { extendedWaitUntil: { visible: 'Saved', timeout: 3000 } },
      { extendedWaitUntil: { visible: { id: 'save' }, timeout: 4000 } },
    ]);
    expect(result.warnings).toEqual([
      {
        line: 2,
        action: 'wait text Saved 3000',
        message: 'wait --scope Cart is not represented by Maestro wait',
      },
      {
        line: 3,
        action: 'wait id="save" 4000',
        message: 'wait --scope Cart is not represented by Maestro wait',
      },
    ]);
  });

  // #3197: `scroll --until` became part of a scroll action, so the export names
  // the stop condition it cannot carry instead of exporting a bare page scroll.
  test('warns when scroll --until exports as a bare Maestro scroll', () => {
    const result = exportReplayScriptToMaestro(`open com.example.app
scroll down --until 'id="far-button"'
`);

    expect(parseYamlDocs(result.yaml)).toEqual([
      { appId: 'com.example.app' },
      [{ launchApp: { appId: 'com.example.app' } }, 'scroll'],
    ]);
    expect(result.warnings).toEqual([
      {
        line: 2,
        // The action label names positionals only, so the flag shows in the message.
        action: 'scroll down',
        message: 'scroll --until id="far-button" is not represented by Maestro scroll',
      },
    ]);
  });

  test('warns for each lost scroll distance and keeps the search limit with the stop condition', () => {
    const result = exportReplayScriptToMaestro(`# Checkout
scroll down
scroll down 0.25
scroll down --pixels 120 --until id=checkout --max-passes 3
`);

    expect(parseYamlDocs(result.yaml)).toEqual([['scroll', 'scroll', 'scroll']]);
    expect(result.warnings).toEqual([
      {
        line: 3,
        action: 'scroll down 0.25',
        message: 'scroll amount 0.25 is not represented by Maestro scroll',
      },
      {
        line: 4,
        action: 'scroll down',
        message: 'scroll --pixels 120 is not represented by Maestro scroll',
      },
      {
        line: 4,
        action: 'scroll down',
        message: 'scroll --until id=checkout --max-passes 3 is not represented by Maestro scroll',
      },
    ]);
  });

  test('warns when explicit long-press durations export to Maestro defaults', () => {
    const result = exportReplayScriptToMaestro(`open com.example.app
longpress "label=\\"Last message\\"" 800
click id="hold-button" --hold-ms 1200
press text="Retry" --hold-ms 1500
`);

    expect(parseYamlDocs(result.yaml)).toEqual([
      { appId: 'com.example.app' },
      [
        { launchApp: { appId: 'com.example.app' } },
        { longPressOn: { text: 'Last message' } },
        { longPressOn: { id: 'hold-button' } },
        { longPressOn: { text: 'Retry' } },
      ],
    ]);
    expect(result.warnings).toEqual([
      {
        line: 2,
        action: 'longpress label="Last message" 800',
        message:
          'label= selectors export as Maestro text; Maestro text matching is broader than agent-device label-only matching',
      },
      {
        line: 2,
        action: 'longpress label="Last message" 800',
        message:
          'long-press duration exports as Maestro longPressOn; Maestro uses its default long-press duration instead of 800ms',
      },
      {
        line: 3,
        action: 'click id="hold-button"',
        message:
          'long-press duration exports as Maestro longPressOn; Maestro uses its default long-press duration instead of 1200ms',
      },
      {
        line: 4,
        action: 'press text="Retry"',
        message:
          'long-press duration exports as Maestro longPressOn; Maestro uses its default long-press duration instead of 1500ms',
      },
    ]);
  });

  test('exports multi-token longpress selectors, coordinates, bare text, and trailing durations', () => {
    const result = exportReplayScriptToMaestro(`open com.example.app
longpress id="save" enabled=true
longpress id="save" enabled=true 800
longpress enabled=true label="Last message" 1200
longpress Save Changes 900
longpress 120 240
longpress 120 240 600
longpress id="save" ""
`);

    expect(() => inspectMaestroFlow(result.yaml, 'longpress.yaml')).not.toThrow();
    expect(parseYamlDocs(result.yaml)).toEqual([
      { appId: 'com.example.app' },
      [
        { launchApp: { appId: 'com.example.app' } },
        { longPressOn: { id: 'save', enabled: true } },
        { longPressOn: { id: 'save', enabled: true } },
        { longPressOn: { enabled: true, text: 'Last message' } },
        { longPressOn: 'Save Changes' },
        { longPressOn: { point: '120,240' } },
        { longPressOn: { point: '120,240' } },
        { longPressOn: { id: 'save' } },
      ],
    ]);
    expect(result.warnings).toEqual([
      {
        line: 3,
        action: 'longpress id="save" enabled=true 800',
        message:
          'long-press duration exports as Maestro longPressOn; Maestro uses its default long-press duration instead of 800ms',
      },
      {
        line: 4,
        action: 'longpress enabled=true label="Last message" 1200',
        message:
          'label= selectors export as Maestro text; Maestro text matching is broader than agent-device label-only matching',
      },
      {
        line: 4,
        action: 'longpress enabled=true label="Last message" 1200',
        message:
          'long-press duration exports as Maestro longPressOn; Maestro uses its default long-press duration instead of 1200ms',
      },
      {
        line: 5,
        action: 'longpress Save Changes 900',
        message:
          'long-press duration exports as Maestro longPressOn; Maestro uses its default long-press duration instead of 900ms',
      },
      {
        line: 7,
        action: 'longpress 120 240 600',
        message:
          'long-press duration exports as Maestro longPressOn; Maestro uses its default long-press duration instead of 600ms',
      },
    ]);
  });

  test('rejects unsupported multi-token longpress selectors and blank numeric tokens', () => {
    const run = () =>
      exportReplayScriptToMaestro(`open com.example.app
longpress id="save" visible 800
longpress "   " 800
wait "   "
wait stable ""
swipe "" "" "" ""
`);
    expect(run).toThrowError(AppError);
    expect(run).toThrowError(
      'line 2 (longpress id="save" visible 800): longpress target is not Maestro-compatible',
    );
    expect(run).toThrowError('line 3 (longpress     800): longpress requires a target');
    expect(run).toThrowError('line 4 (wait): wait selector is not Maestro-compatible');
    expect(run).toThrowError(
      'line 5 (wait stable): wait stable takes at most a numeric quietMs and timeoutMs',
    );
    expect(run).toThrowError('line 6 (swipe): only coordinate swipe exports to Maestro');
  });

  test('warns when double-tap and hold exports ignore repeated tap options', () => {
    const result = exportReplayScriptToMaestro(`open com.example.app
click id="retry" --double-tap --count 2 --interval-ms 200
press text="Hold" --hold-ms 1000 --count 3 --interval-ms 150
`);

    expect(parseYamlDocs(result.yaml)).toEqual([
      { appId: 'com.example.app' },
      [
        { launchApp: { appId: 'com.example.app' } },
        { doubleTapOn: { id: 'retry' } },
        { longPressOn: { text: 'Hold' } },
      ],
    ]);
    expect(result.warnings).toEqual([
      {
        line: 2,
        action: 'click id="retry"',
        message: 'tap --count 2 is not represented by Maestro doubleTapOn',
      },
      {
        line: 2,
        action: 'click id="retry"',
        message: 'tap --interval-ms 200 is not represented by Maestro doubleTapOn',
      },
      {
        line: 3,
        action: 'press text="Hold"',
        message:
          'long-press duration exports as Maestro longPressOn; Maestro uses its default long-press duration instead of 1000ms',
      },
      {
        line: 3,
        action: 'press text="Hold"',
        message: 'tap --count 3 is not represented by Maestro longPressOn',
      },
      {
        line: 3,
        action: 'press text="Hold"',
        message: 'tap --interval-ms 150 is not represented by Maestro longPressOn',
      },
    ]);
  });

  test('exports cropped screenshots with their target selector', () => {
    const result = exportReplayScriptToMaestro(`open com.example.app
screenshot checkout.png --crop-on id="amount"
`);

    expect(parseYamlDocs(result.yaml)).toEqual([
      { appId: 'com.example.app' },
      [
        { launchApp: { appId: 'com.example.app' } },
        { takeScreenshot: { path: 'checkout.png', cropOn: { id: 'amount' } } },
      ],
    ]);
    expect(result.warnings).toEqual([]);
  });

  test('rejects incompatible screenshot crop targets with the source line and action', () => {
    const run = () =>
      exportReplayScriptToMaestro(`open com.example.app
screenshot checkout.png --crop-on @e3
`);
    expect(run).toThrowError(AppError);
    expect(run).toThrowError(
      expect.objectContaining({
        code: 'INVALID_ARGS',
        message: expect.stringContaining(
          'line 2 (screenshot checkout.png): screenshot --crop-on target is not Maestro-compatible',
        ),
        details: {
          unsupported: [
            {
              line: 2,
              action: 'screenshot checkout.png',
              message: 'screenshot --crop-on target is not Maestro-compatible',
            },
          ],
        },
      }),
    );
  });

  test('rejects native-only replay actions', () => {
    expect(() =>
      exportReplayScriptToMaestro(`open com.example.app
snapshot -i
get text id="status"
`),
    ).toThrowError(AppError);
    try {
      exportReplayScriptToMaestro(`open com.example.app
snapshot -i
get text id="status"
`);
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).message).toContain('line 2 (snapshot)');
      expect((error as AppError).message).toContain('line 3 (get text id="status")');
    }
  });
});

function exportReplayScriptToMaestro(script: string) {
  const parsed = parseReplayScriptDetailed(script);
  return exportReplayActionsToMaestro(parsed.actions, {
    actionLines: parsed.actionLines,
    metadata: readReplayScriptMetadata(script),
    resolveSelector: (expression) =>
      projectSelectorExpression(expression, MAESTRO_SELECTOR_PROJECTION),
  });
}

function readExportDiagnostics(script: string) {
  try {
    return exportReplayScriptToMaestro(script).warnings;
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return { message: error.message, details: error.details };
  }
}

function parseYamlDocs(script: string): unknown[] {
  return parseAllDocuments(script).map((doc) => doc.toJSON());
}
