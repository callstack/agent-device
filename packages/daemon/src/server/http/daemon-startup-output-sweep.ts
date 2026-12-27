import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readDaemonStopIdentity } from '@agent-device/daemon-contracts/daemon-registration';
import type { DaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import type { ResourceDiagnostic } from '@agent-device/host-kit/diagnostics';
import { classifyOwnerLiveness } from '@agent-device/host-kit/process';
import { errorMessage } from '@agent-device/kernel/errors';
import { attributeReservedOutputs } from '../../resources/artifact-tracking.ts';

/**
 * Removes the reserved outputs a killed daemon of this state directory left. No artifact id outlives
 * its daemon, so nothing can serve them. The caller holds the registration and accepts no request yet.
 */
export function sweepReservedOutputs(
  paths: DaemonPaths,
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
  const root = os.tmpdir();
  attempt(root, () => {
    const generated = new RegExp(`^${attributeReservedOutputs(paths.baseDir)}[A-Za-z0-9]{6}$`);
    const uid = process.getuid?.();
    if (uid === undefined) return;
    const { ownership, identity } = readDaemonStopIdentity(paths.infoPath);
    const owner = identity ? classifyOwnerLiveness({ owner: identity }) : ownership;
    if (!['absent', 'owner-process-dead', 'owner-process-reused'].includes(owner)) {
      throw new Error(`Another daemon can own the outputs: ${owner}.`);
    }
    // Only the system makes a root-owned link, such as /tmp on macOS.
    const stat = fs.lstatSync(root);
    if (stat.isSymbolicLink() && stat.uid !== 0) {
      throw new Error('The temporary directory is a link that a user made.');
    }
    for (const name of fs.readdirSync(root).filter((entry) => generated.test(entry))) {
      const directory = path.join(root, name);
      attempt(directory, () => removeReservation(directory, uid));
    }
  });
}

/** A reservation holds at most the one file its command writes. Anything else is kept. */
function removeReservation(directory: string, uid: number): void {
  const stat = fs.lstatSync(directory);
  const owned = stat.isDirectory() && stat.uid === uid;
  const entries = owned ? fs.readdirSync(directory, { withFileTypes: true }) : [];
  if (!owned || entries.length > 1 || entries.some((entry) => !entry.isFile())) {
    throw new Error('The directory does not hold only a reserved output.');
  }
  for (const { name } of entries) fs.unlinkSync(path.join(directory, name));
  fs.rmdirSync(directory);
}
