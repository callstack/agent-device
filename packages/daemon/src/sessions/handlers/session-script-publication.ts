import type { DaemonResponse } from '@agent-device/kernel/contracts';
import { INTERNAL_COMMANDS } from '@agent-device/command-registry/catalog';
import { AppError, normalizeError, type ReasonTable } from '@agent-device/kernel/errors';
import { successText } from '@agent-device/kernel/success-text';
import {
  effectiveWriteForce,
  isAuthoringArmedSession,
  markActivePublicationDone,
  remoteScriptDelivery,
  retargetActivePublication,
} from '../../core/session-script-publication-capability.ts';
import { isRepairArmedSession } from '../../core/session-replay-transaction.ts';
import { SessionStore } from '../../core/session-store.ts';
import type { DaemonRequest } from '../../core/daemon-request.ts';
import { callerSessionName } from '../../core/session-tenant-scope.ts';
import type { SessionState } from '../../core/session-state.ts';

const SCRIPT_PUBLICATION_REASONS = {
  // A remote recording is delivered to its `--save-script` path, so `session save-script` cannot
  // publish it.
  remoteUnsupported: { reason: 'remote_script_publication_unsupported' },
} as const satisfies ReasonTable<'session'>;

export function handleSessionScriptPublication(params: {
  req: DaemonRequest;
  sessionName: string;
  sessionStore: SessionStore;
}): DaemonResponse | null {
  const { req, sessionName, sessionStore } = params;
  if (req.command !== INTERNAL_COMMANDS.sessionSaveScript) return null;
  if ((req.positionals?.length ?? 0) > 1) {
    return failure(
      new AppError('INVALID_ARGS', 'session save-script accepts at most one output path.'),
    );
  }

  const ref = sessionStore.lookup(sessionName);
  if (!ref) {
    return failure(
      new AppError(
        'SESSION_NOT_FOUND',
        `No active session "${callerSessionName(req, sessionName)}".`,
        {
          hint: 'Start a fresh journey with open <app> --save-script[=<path>], then retry.',
        },
      ),
    );
  }
  const session = sessionStore.requireCurrent(ref);
  const eligibilityError = validatePublicationEligibility(session);
  if (eligibilityError) return failure(eligibilityError);

  const explicitPath = req.positionals?.[0]?.trim();
  if (req.positionals?.[0] !== undefined && !explicitPath) {
    return failure(new AppError('INVALID_ARGS', 'session save-script path cannot be empty.'));
  }
  retargetActivePublication(
    session,
    { explicitPath, liveForce: req.flags?.force },
    sessionStore.host.cwd,
  );

  const result = sessionStore.writeSessionLog(ref, {
    force: effectiveWriteForce(session, req.flags?.force),
    publication: 'active',
  });
  if (!result.written) {
    return failure(
      result.error ??
        new AppError('COMMAND_FAILED', 'The active session script was not published.', {
          retriable: true,
          hint: 'The session remains armed; retry session save-script.',
        }),
    );
  }

  markActivePublicationDone(session, result.path);
  return {
    ok: true,
    data: {
      session: session.name,
      savedScript: result.path,
      actionCount: result.actionCount,
      ...successText(`Published script: ${result.path}`),
    },
  };
}

type PublicationIneligibility = 'repair' | 'remote' | 'aborted' | 'published' | 'not-armed';

/** Why this session cannot publish its active recording, or `undefined` when it can. */
function publicationIneligibility(session: SessionState): PublicationIneligibility | undefined {
  if (isRepairArmedSession(session)) return 'repair';
  if (remoteScriptDelivery(session)) return 'remote';
  const state = session.scriptPublication;
  if (state?.kind === 'authoring' && state.status !== 'armed') return state.status;
  return isAuthoringArmedSession(session) ? undefined : 'not-armed';
}

const PUBLICATION_INELIGIBILITY_ERRORS: Record<PublicationIneligibility, () => AppError> = {
  repair: () =>
    new AppError(
      'COMMAND_FAILED',
      'This session has an active .ad repair transaction and cannot use ordinary active-session publication.',
      {
        hint: 'Finish or abort the repair through replay --from and its existing close/teardown protocol.',
      },
    ),
  remote: () =>
    new AppError(
      'COMMAND_FAILED',
      'A remote recording is delivered to its --save-script path, not published from the session.',
      {
        reason: SCRIPT_PUBLICATION_REASONS.remoteUnsupported.reason,
        hint: 'The --save-script file already holds the recording through the last action, and close writes the final script there.',
      },
    ),
  aborted: () =>
    new AppError(
      'COMMAND_FAILED',
      'This script recording was aborted by a second successful open and cannot be published.',
      { hint: 'Close this session and start a fresh one with open <app> --save-script[=<path>].' },
    ),
  published: () =>
    new AppError('COMMAND_FAILED', 'This script recording has already been published.', {
      hint: 'Continue using the live session, or close it and start a fresh authoring session.',
    }),
  'not-armed': () =>
    new AppError(
      'COMMAND_FAILED',
      'Script recording was not armed before this journey began; session history cannot be published without recording-time target evidence.',
      { hint: 'Close this session and start a fresh one with open <app> --save-script[=<path>].' },
    ),
};

function validatePublicationEligibility(session: SessionState): AppError | undefined {
  const reason = publicationIneligibility(session);
  return reason ? PUBLICATION_INELIGIBILITY_ERRORS[reason]() : undefined;
}

function failure(error: AppError): Extract<DaemonResponse, { ok: false }> {
  return { ok: false, error: normalizeError(error) };
}
