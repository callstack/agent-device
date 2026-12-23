import fs from 'node:fs';
import path from 'node:path';
import { perfCaptureResourceStore } from '@agent-device/capture-kit/perf-capture-resource-store';
import { screenRecordingResourceStore } from '@agent-device/capture-kit/screen-recording-resource-store';
import type { ResourceDiagnostic } from '@agent-device/host-kit/diagnostics';
import { errorMessage } from '@agent-device/kernel/errors';
import { reserveOutputsUnder } from '../../resources/artifact-tracking.ts';

/** The random part of every name the daemon chooses for a capture file. */
const CAPTURE_ID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/;

/**
 * Startup, after registration and before requests: removes the private outputs a killed daemon of
 * this state directory left. No artifact id outlives its daemon, so nothing can serve them.
 */
export function sweepDaemonOutputsAtStartup(
  stateDir: string,
  sessionsDir: string,
  onDiagnostic: (diagnostic: ResourceDiagnostic) => void,
): void {
  const attempt = (resourcePath: string, sweep: () => void) => {
    try {
      sweep();
    } catch (error) {
      const data = { error: errorMessage(error) };
      onDiagnostic({ phase: 'daemon_output_sweep_failed', resourcePath, data });
    }
  };
  const record = path.join(stateDir, 'reserved-output-root');
  attempt(record, () => reserveOutputsUnder(record).removeRecorded());
  const captures = path.join(stateDir, 'outputs');
  attempt(captures, () => sweepCaptures(captures, sessionsDir));
}

/** Keeps every file that an unfinished capture names, because a stop or a recovery can finish it. */
function sweepCaptures(directory: string, sessionsDir: string): void {
  const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory()) throw new Error('The capture output path is not a directory.');
  // The stores list an unreadable directory as empty, which must not read as "no captures".
  if (fs.existsSync(sessionsDir)) fs.readdirSync(sessionsDir);
  const unfinished = [screenRecordingResourceStore, perfCaptureResourceStore].flatMap((store) =>
    store.list(sessionsDir).map((file) => {
      const record = store.read(file);
      if (record.status === 'unreattachable') throw new Error(`${file} cannot be read.`);
      const open = record.status === 'decoded' && record.envelope.lifecycle !== 'completed';
      return open ? JSON.stringify(record.envelope) : '';
    }),
  );
  for (const name of fs.readdirSync(directory)) {
    const id = CAPTURE_ID.exec(name)?.[0];
    if (!id || unfinished.some((capture) => capture.includes(id))) continue;
    fs.rmSync(path.join(directory, name), { recursive: true });
  }
}
