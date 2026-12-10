import fs from 'node:fs';
import path from 'node:path';
import type { CommittedOutput, ProducerOutputs } from '@agent-device/contracts/device';
import { mkdtempForTestSync } from './tmp-dir.fixtures.ts';

export type RecordedProducerOutputs = ProducerOutputs & {
  /** Every output committed so far, oldest first. */
  readonly committed: CommittedOutput[];
  /** The file names reservations asked for, in reservation order. */
  readonly reservedNames: string[];
  /** Ends one committed output, as a download, the daemon's retention, or a newer commit does. */
  expire(artifactId: string): void;
};

/**
 * The daemon's output port as a provider sees it: each reservation is a private destination, and each commit
 * moves the write to a file of its own under a fresh id.
 */
export function recordedProducerOutputs(): RecordedProducerOutputs {
  const dir = mkdtempForTestSync('limrun-outputs-');
  const committed: CommittedOutput[] = [];
  const reservedNames: string[] = [];
  const expired = new Set<string>();
  return {
    committed,
    reservedNames,
    expire: (artifactId) => {
      expired.add(artifactId);
    },
    reserve: (_kind, fileName) => {
      reservedNames.push(fileName);
      const destination = path.join(dir, `reservation-${reservedNames.length}.partial`);
      return {
        sink: { kind: 'file', destination },
        commit: async () => {
          if (!fs.lstatSync(destination, { throwIfNoEntry: false })?.isFile()) {
            throw new Error('Nothing was written to the output destination.');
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
        },
        discard: async () => {
          fs.rmSync(destination, { force: true });
        },
      };
    },
  };
}
