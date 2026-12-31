import {
  ALERT_ACTIONS,
  parseAlertAction,
  type AlertAction,
} from '@agent-device/contracts/alert-contract';
import { PUBLIC_COMMANDS } from '@agent-device/command-registry/catalog';
import type { AlertCommandOptions } from '@agent-device/contracts/client';
import { ALERT_FLAGS } from '@agent-device/command-registry/flag-groups';
import { enumField, integerField, optionField } from '../command-input.ts';
import { compactRecord } from '../input-readers.ts';
import {
  commonInputFromFlags,
  direct,
  optionalNumber,
  readFiniteNumber,
} from '../cli-grammar/common.ts';
import type { CliReader, DaemonWriter } from '../cli-grammar/types.ts';
import { defineCommandFacet } from '../family/types.ts';
import { defineFieldCommandMetadata } from '../field-command-contract.ts';
import { AppError } from '@agent-device/kernel/errors';

const ALERT_COMMAND_NAME = 'alert';

const alertCommandDescription =
  "Inspect, wait for, accept, or dismiss a platform alert. The get action reads alert content; accept and dismiss change the active alert state. Each iOS XCTest execution activates once, then only observes. Apple XCTest and Limrun iOS choose English labels only, by preference (Allow While Using App before Allow Once), the same on simulators and physical devices. Open, Done, and Confirm… accept; Keep Browsing, Deny, and Skip dismiss. On the Apple XCUITest runner, dismiss taps only a recognized decline label (Cancel, Don't Allow, Ask App Not to Track, and similar). When no button ranks for the action, including any non-English prompt and a lone unknown button, accept and dismiss tap nothing and answer ALERT_BUTTON_NOT_FOUND with details.reason alert_button_not_found; equally ranked buttons answer ALERT_BUTTON_AMBIGUOUS with details.reason alert_button_ambiguous. Both refusals carry details.alertTitle and details.alertButtons, the enabled buttons' labels. Pass one of those labels as label with accept or dismiss: on the Apple XCUITest runner it activates the one enabled button of the current system-modal host's system alert (SpringBoard on iOS, PineBoard on tvOS) whose label is exactly that text, in any language and whatever it ranks. On tvOS, if PineBoard initially focuses a hint, no answer button has focus. Move focus with tv-remote before answering. A press on an unfocused button is refused with a focus hint. It never addresses an app's own alert or the app underneath, rechecks the alert right before the tap, and succeeds only when that alert is gone. It refuses with the same codes, having tapped nothing, when no enabled button or several carry the label, or when the alert changed before the tap. Android and the macOS helper refuse label with details.reason alert-label-unsupported. On Android, accept and dismiss press a button only after two tree reads 600 ms apart report it with the same label at the same position, so a prompt that is still sliding in is not pressed where it was; when no two such reads agree within the alert window, they answer alert-button-moving with dispatched: no. The get action exposes the same labels. The timeout argument is the poll window only for wait: a wait polls its whole window, accepted up to 2147453647 ms, and a longer one is refused before anything runs with details.reason: alert-wait-window-too-long and details.maxWaitWindowMs, never shortened. On the Apple XCUITest runner, get takes the same argument as the runner's read budget (10 s by default, at least 1.5 s, at most 25 s); other backends' get ignores it. For wait, the first XCTest read uses the requested window capped at 25 s; later reads use the remaining window with the same cap, without the 1.5 s floor. Every backend's accept and dismiss run their own retry window and ignore the argument. A get the runner's watchdog (the same budget) cuts off answers runner_main_thread_timeout with dispatched: unknown, which does not mean no alert; the next get waits out RUNNER_BUSY while abandoned work drains, and still answers RUNNER_BUSY (dispatched: no) if that outlasts the bounded resends. A get result with status none reports no alert. An alert-not-found refusal means no alert was found and no button was pressed. An alert-wait-timeout means no actionable alert resolved within the wait window. A refusal with dispatched: no means no button was activated. On the Apple XCUITest runner, ALERT_NOT_ACTIVATED carries details.dispatched: no because no button was activated, while ALERT_DEADLINE_EXCEEDED and ALERT_CONFIRMATION_UNAVAILABLE carry details.dispatched: unknown and details.reason: alert-window-expired after the one activation, so the press may have happened. After a press, an unconfirmed outcome leaves the resulting alert state unknown.";

const alertCommandMetadata = defineFieldCommandMetadata(
  ALERT_COMMAND_NAME,
  alertCommandDescription,
  {
    action: enumField(ALERT_ACTIONS),
    timeoutMs: integerField(),
    label: optionField('label'),
  },
);

const alertCliSchema = {
  usageOverride: 'alert [get|accept|dismiss|wait] [timeout]',
  positionalArgs: ['action?', 'timeout?'],
  allowedFlags: ALERT_FLAGS,
} as const;

export const alertCliReader: CliReader = (positionals, flags) => ({
  ...commonInputFromFlags(flags),
  ...readAlertInput(positionals),
  ...compactRecord({ label: flags.label }),
});

export const alertDaemonWriter: DaemonWriter = direct(PUBLIC_COMMANDS.alert, (input) =>
  alertPositionals(input as AlertCommandOptions),
);

export const alertCommandFacet = defineCommandFacet({
  name: ALERT_COMMAND_NAME,
  effect: 'destructive',
  text: {
    summary: 'Inspect, accept, or dismiss a platform alert',
    searchHint: 'dialog',
    cliDetail:
      'Answer a system prompt in another language by its button: pick a label from details.alertButtons and run alert accept --label "<button>" or alert dismiss --label "<button>". On iOS, answer an app\'s own alert or popup with snapshot -i and press @ref. To close an iOS popup without a button, take a screenshot and press an empty point outside the popup.',
  },
  metadata: alertCommandMetadata,
  run: (client, input) => client.command.alert(input),
  cliSchema: alertCliSchema,
  cliReader: alertCliReader,
  daemonWriter: alertDaemonWriter,
});

function alertPositionals(input: AlertCommandOptions): string[] {
  return [input.action ?? 'get', ...optionalNumber(input.timeoutMs)];
}

function readAlertInput(positionals: string[]): Record<string, unknown> {
  if (positionals.length > 2) {
    throw new AppError('INVALID_ARGS', 'alert accepts at most action and timeout arguments.');
  }
  const action = readAlertAction(positionals[0]);
  const timeoutMs = readFiniteNumber(positionals[1], 'alert timeout');
  return compactRecord({ action, timeoutMs });
}

function readAlertAction(value: string | undefined): AlertAction | undefined {
  if (value === undefined) return undefined;
  const action = parseAlertAction(value);
  if (action) return action;
  throw new AppError('INVALID_ARGS', 'alert action must be get, accept, dismiss, or wait.');
}
