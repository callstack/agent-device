import { subscribe } from 'node:diagnostics_channel';
import { appendFileSync } from 'node:fs';
import { basename } from 'node:path';

// Record only launch kinds. A build or cache lookup is not a guest process.
subscribe('child_process', ({ process: child }) => {
  child.once('spawn', () => {
    const args = child.spawnargs;
    const spawn = args.indexOf('spawn');
    const helper =
      spawn > 0 &&
      args.slice(0, spawn).some((arg) => basename(arg) === 'simctl') &&
      args[spawn + 2];
    if (helper && ['snapshot-bridge', 'simulator-input'].includes(basename(helper))) {
      appendFileSync(process.env.NATIVE_LAUNCH_LOG, basename(helper) + '\n');
    }
    if (args.some((arg) => /^(test-without-building|test)$|\.xctrunner$/i.test(arg))) {
      appendFileSync(process.env.NATIVE_LAUNCH_LOG, 'runner\n');
    }
  });
});
