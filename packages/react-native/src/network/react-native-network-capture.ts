import fs from 'node:fs';
import { captureHostEnvironment } from '@agent-device/host-kit/process';
import { networkCaptureLogPath } from './network-capture-state.ts';
import { runNetworkCaptureWorker } from './network-capture-worker.ts';

const [capturePath, token] = process.argv.slice(2);
if (!capturePath || !token) {
  console.error('usage: react-native-network-capture <capturePath> <token>');
  process.exitCode = 1;
} else {
  void runNetworkCaptureWorker({
    capturePath,
    token,
    host: captureHostEnvironment(process),
  }).catch((error) => {
    // Only a failure leaves a log beside the record; a clean run leaves nothing in the session.
    try {
      fs.appendFileSync(
        networkCaptureLogPath(capturePath),
        `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
      );
    } catch {}
    process.exitCode = 1;
  });
}
