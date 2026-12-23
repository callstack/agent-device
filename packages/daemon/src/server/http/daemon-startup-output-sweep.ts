import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { perfCaptureResourceStore } from '@agent-device/capture-kit/perf-capture-resource-store';
import { screenRecordingResourceStore } from '@agent-device/capture-kit/screen-recording-resource-store';
import type { ResourceDiagnostic } from '@agent-device/host-kit/diagnostics';
import { errorMessage } from '@agent-device/kernel/errors';
import { attributeReservedOutputs } from '../../resources/artifact-tracking.ts';

const ID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
/** The complete names the daemon chooses for remote recordings, traces and perf captures. */
const CAPTURE_NAME = new RegExp(
  `^(?:recording-${ID}(?:\\.part-\\d{3,})?(?:\\.gesture-telemetry)?\\.[a-z0-9]+|trace-${ID}\\.log|` +
    `${ID}(?:-perf-cpu-profile|-perf-trace)?\\.trace|${ID}-app\\.perfetto-trace|${ID}-cpu\\.perf\\.data)$`,
);

/**
 * Removes the private outputs a killed daemon of this state directory left. No artifact id outlives its
 * daemon, so nothing can serve them. The caller holds the registration and accepts no request yet.
 */
export function sweepDaemonOutputs(
  stateDir: string,
  sessionsDir: string,
  onDiagnostic: (diagnostic: ResourceDiagnostic) => void,
): void {
  const attempt = (resourcePath: string, run: () => void) => {
    try {
      run();
    } catch (error) {
      const data = { error: errorMessage(error) };
      onDiagnostic({ phase: 'daemon_output_sweep_failed', resourcePath, data });
    }
  };
  const remove = (file: string) => attempt(file, () => fs.rmSync(file, { recursive: true }));
  attempt(stateDir, () => {
    const identity = `${fs.realpathSync(stateDir)}:${fs.statSync(stateDir).ino}`;
    const digest = createHash('sha256').update(identity).digest('hex').slice(0, 12);
    leftoverReservations(os.tmpdir(), attributeReservedOutputs(digest)).forEach(remove);
  });
  attempt(sessionsDir, () => leftoverCaptures(sessionsDir).forEach(remove));
}

function leftoverReservations(directory: string, prefix: string): string[] {
  const uid = process.getuid?.();
  if (uid === undefined) return [];
  return listDirectory(directory)
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(prefix))
    .map((entry) => path.join(directory, entry.name))
    .filter((file) => fs.lstatSync(file).uid === uid);
}

/** Lists every session before anything is removed, so one that cannot be judged keeps all files. */
function leftoverCaptures(sessionsDir: string): string[] {
  return listDirectory(sessionsDir).flatMap((session) => {
    const directory = path.join(sessionsDir, session.name);
    if (session.isSymbolicLink()) throw new Error(`Session entry is a link: ${directory}`);
    if (!session.isDirectory()) return [];
    const unfinished = unfinishedCaptures(directory);
    return listDirectory(directory)
      .filter(({ name }) => CAPTURE_NAME.test(name) && !unfinished.some((keeps) => keeps(name)))
      .map(({ name }) => path.join(directory, name));
  });
}

/** What each unfinished capture still needs: its own file with the siblings named after it. */
function unfinishedCaptures(sessionDir: string): Array<(name: string) => boolean> {
  return [screenRecordingResourceStore, perfCaptureResourceStore].flatMap((store) => {
    const record = store.read(store.resolvePath(sessionDir));
    if (record.status === 'unreattachable') throw new Error(`${sessionDir}: ${record.message}`);
    if (record.status === 'missing' || record.envelope.lifecycle === 'completed') return [];
    const { remoteCapturePath, remoteCaptureOutputPath } = record.envelope.metadata ?? {};
    const file = remoteCapturePath ?? remoteCaptureOutputPath;
    if (typeof file !== 'string') return [() => true];
    const { base, name: stem } = path.parse(file);
    return [(name) => name === base || name.startsWith(`${stem}.`)];
  });
}

function listDirectory(directory: string): fs.Dirent[] {
  try {
    return fs.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}
