import fs from 'node:fs';
import { captureHostEnvironment } from '@agent-device/host-kit/process';
import { networkCapturePaths } from './network-capture-state.ts';
import { runNetworkCaptureWorker } from './network-capture-worker.ts';

const [sessionStateDir, token] = process.argv.slice(2);
if (!sessionStateDir || !token) {
  console.error('usage: react-native-network-capture <sessionStateDir> <token>');
  process.exitCode = 1;
} else {
  void runNetworkCaptureWorker({
    sessionStateDir,
    token,
    host: captureHostEnvironment(process),
  }).catch((error) => {
    // Only a failure leaves a log beside the records; a clean run leaves nothing in the session.
    try {
      fs.appendFileSync(
        networkCapturePaths(sessionStateDir).log,
        `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
      );
    } catch {}
    process.exitCode = 1;
  });
}
