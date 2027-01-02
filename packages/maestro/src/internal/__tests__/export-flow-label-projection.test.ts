import { parseAllDocuments } from 'yaml';
import { expect, test } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import type { SessionAction } from '@agent-device/contracts/session';
import { exportReplayActionsToMaestro, inspectMaestroFlow } from '../../index.ts';
import { compileMaestroSelector, matchesMaestroTypedSelector } from '../runtime-target-policy.ts';
import { MAESTRO_SELECTOR_PROJECTION } from '../selector-vocabulary.ts';
import { projectSelectorExpression } from '@agent-device/selectors';

function resolveSelector(expression: string) {
  return projectSelectorExpression(expression, MAESTRO_SELECTOR_PROJECTION);
}

test('exported literal IDs match only the original target', () => {
  const { yaml } = exportReplayActionsToMaestro(
    [action('open', ['com.example.app']), action('press', ['id="cart.pay"'])],
    { resolveSelector },
  );
  const commands = parseAllDocuments(yaml)[1]!.toJSON();
  const selector = compileMaestroSelector(commands[1].tapOn);
  const ids = ['cart.pay', 'cartXpay', 'cart-pay'];
  expect(
    ids.filter((identifier, index) => matchesMaestroTypedSelector({ identifier, index }, selector)),
  ).toEqual(['cart.pay']);
});

test.each([
  ['id="Save" || label="Save"', 'Save'],
  ['id="cart.${ID}+"', { id: 'cart\\.${ID}\\+' }],
] as const)('exports %s as a Maestro tap target', (expression, tapOn) => {
  const { yaml } = exportReplayActionsToMaestro(
    [action('open', ['com.example.app']), action('press', [expression])],
    { resolveSelector },
  );
  expect(parseAllDocuments(yaml)[1]!.toJSON()[1]).toEqual({ tapOn });
});

test('reports the source line when escaping an ID exceeds the Maestro pattern limit', () => {
  const id = 'x'.repeat(255) + '.';
  expect(() =>
    exportReplayActionsToMaestro([action('press', [`id="${id}"`])], {
      actionLines: [7],
      resolveSelector,
    }),
  ).toThrow('line 7 (press');
});

test('projects native label selectors to text with a warning and self-parses', () => {
  const result = exportReplayActionsToMaestro(
    [action('open', ['com.example.app']), action('click', ['label="Save"'])],
    {
      actionLines: [1, 2],
      resolveSelector,
    },
  );

  expect(parseAllDocuments(result.yaml).map((document) => document.toJSON())).toEqual([
    { appId: 'com.example.app' },
    [{ launchApp: { appId: 'com.example.app' } }, { tapOn: { text: 'Save' } }],
  ]);
  expect(result.warnings).toEqual([
    {
      line: 2,
      action: 'click label="Save"',
      message:
        'label= selectors export as Maestro text; Maestro text matching is broader than agent-device label-only matching',
    },
  ]);
  expect(() => inspectMaestroFlow(result.yaml, 'exported.yaml')).not.toThrow();
});

test('keeps compound selectors that include label as hard export errors', () => {
  expect(() =>
    exportReplayActionsToMaestro([action('click', ['role=button label="Save"'])], {
      resolveSelector,
    }),
  ).toThrow(AppError);
});

test('does not export strict wait absent as Maestro notVisible', () => {
  let thrown: unknown;
  try {
    exportReplayActionsToMaestro([action('wait', ['absent', 'label="Removed"', '1000'])], {
      resolveSelector,
    });
  } catch (error) {
    thrown = error;
  }

  expect(thrown).toBeInstanceOf(AppError);
  if (!(thrown instanceof AppError)) return;
  expect(thrown.message).toMatch(/unsupported|strict absence/i);
  expect(thrown.message).not.toMatch(/notVisible/i);
});

function action(command: string, positionals: string[]): SessionAction {
  return { ts: 0, command, positionals, flags: {} };
}
