import fs from 'node:fs';
import path from 'node:path';
import type { CommittedOutput, ProducerOutputs } from '@agent-device/contracts/device';
import { mkdtempForTestSync } from './tmp-dir.fixtures.ts';

export type RecordedProducerOutputs = ProducerOutputs & {
  /** Where every reservation and output lies. */
  readonly dir: string;
  /** Every output published so far, oldest first. */
  readonly committed: CommittedOutput[];
  /** The ids published as a final delivery. */
  readonly delivered: string[];
  /** The file names reservations asked for, in reservation order. */
  readonly reservedNames: string[];
  /** Ends one published output, as a download, the daemon's retention, or a newer commit does. */
  expire(artifactId: string): void;
  /** What the daemon does the moment the lease starts to end. */
  endLease(): void;
};

/**
 * The daemon's output port as a provider sees it: each reservation is a private destination, and each
 * publication moves the write to a file of its own under a fresh id. The end of the lease refuses further
 * snapshots and retires the published ones; a reservation then delivers once.
 */
export function recordedProducerOutputs(): RecordedProducerOutputs {
  const dir = mkdtempForTestSync('limrun-outputs-');
  const committed: CommittedOutput[] = [];
  const delivered: string[] = [];
  const reservedNames: string[] = [];
  const expired = new Set<string>();
  let leaseEnded = false;
  const retireSnapshots = (): void => {
    for (const { artifactId } of committed) {
      if (!delivered.includes(artifactId)) expired.add(artifactId);
    }
  };
  return {
    dir,
    committed,
    delivered,
    reservedNames,
    expire: (artifactId) => {
      expired.add(artifactId);
    },
    endLease: () => {
      leaseEnded = true;
      retireSnapshots();
    },
    reserve: (_kind, fileName) => {
      if (leaseEnded) throw new Error('The lease ended.');
      reservedNames.push(fileName);
      const destination = path.join(dir, `reservation-${reservedNames.length}.partial`);
      let open = true;
      const publish = (allowed: boolean): CommittedOutput => {
        if (!allowed || !fs.lstatSync(destination, { throwIfNoEntry: false })?.isFile()) {
          fs.rmSync(destination, { force: true });
          throw new Error('The daemon refused the output.');
        }
        const artifactId = `output-${committed.length + 1}`;
        const committedPath = path.join(dir, `${artifactId}${path.extname(fileName)}`);
        fs.renameSync(destination, committedPath);
        const output = {
          artifactId,
          path: committedPath,
          available: () => !expired.has(artifactId),
        };
        committed.push(output);
        return output;
      };
      return {
        sink: { kind: 'file', destination },
        live: () => open && !leaseEnded,
        commit: async () => publish(open && !leaseEnded),
        deliver: async () => {
          retireSnapshots();
          const output = publish(open);
          open = false;
          delivered.push(output.artifactId);
          return output;
        },
        discard: async () => {
          open = false;
          fs.rmSync(destination, { force: true });
        },
      };
    },
  };
}
