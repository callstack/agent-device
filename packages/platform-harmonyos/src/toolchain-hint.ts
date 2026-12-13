import { harmonyToolchainRootEnvNames } from './toolchain-roots.ts';

export const HARMONY_HDC_MISSING_HINT =
  `Install HarmonyOS Command Line Tools, then add its sdk/default/openharmony/toolchains ` +
  `directory to PATH, or set ${harmonyToolchainRootEnvNames()}. The daemon keeps the environment it started with. ` +
  'On the daemon host, run `agent-device daemon stop` with the same `--state-dir` if you used one. ' +
  'Rerun the command from a shell on that host with the updated environment, then retry from your client.';
