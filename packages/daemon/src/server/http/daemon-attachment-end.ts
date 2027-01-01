import { emitDaemonDiagnostic } from './daemon-startup-diagnostics.ts';

/** Lets a command that started at the very end of the booking answer first. */
const ATTACHMENT_END_GRACE_MS = 60_000;
/** A poll against the clock, because a timer for the whole wait drifts when the computer sleeps. */
const ATTACHMENT_END_POLL_MS = 5_000;

/**
 * Closes the daemon of a hosted attachment after its credential ended, whatever sessions, recordings
 * or cleanup retries are left: nothing on the device can be reached any more.
 */
export function closeAfterAttachmentEnd(params: {
  endsAt: number;
  logPath: string;
  close: () => Promise<unknown>;
  closed: Promise<unknown>;
}): void {
  const { endsAt, logPath, close, closed } = params;
  const poll = setInterval(() => {
    if (Date.now() < endsAt + ATTACHMENT_END_GRACE_MS) return;
    clearInterval(poll);
    void emitDaemonDiagnostic(logPath, 'daemon_attachment_ended', { endsAt }, 'info')
      .catch(() => {})
      .then(close)
      .catch(() => {});
  }, ATTACHMENT_END_POLL_MS);
  poll.unref();
  const stop = () => clearInterval(poll);
  void closed.then(stop, stop);
}
