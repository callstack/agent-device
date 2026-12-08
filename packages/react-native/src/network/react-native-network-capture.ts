import { captureHostEnvironment } from '@agent-device/host-kit/process';
import { runNetworkCaptureWorker } from './network-capture-worker.ts';

const [stateDir, session, token] = process.argv.slice(2);
if (!stateDir || !session || !token) {
  console.error('usage: react-native-network-capture <stateDir> <session> <token>');
  process.exitCode = 1;
} else {
  void runNetworkCaptureWorker({
    scope: { stateDir, session },
    token,
    host: captureHostEnvironment(process),
  }).catch((error) => {
    console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
    process.exitCode = 1;
  });
}
