import { captureHostEnvironment } from '@agent-device/host-kit/process';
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
    console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
    process.exitCode = 1;
  });
}
