export {
  androidAdbResultError,
  attachAdbFailureHint,
  classifyAndroidAdbFailure as classifyAdbFailure,
  type AndroidAdbFailureClassification,
} from './adb-failure.ts';
export { runAndroidHostAdb, withAndroidHostAdbTransport } from './adb-host.ts';
export { createAndroidPortReverseManager } from './adb-port-reverse.ts';
export {
  admittedAdbCommand,
  createDeviceAdbExecutor,
  createLocalAndroidAdbProvider,
  resolveAndroidAdbExecutor,
  resolveAndroidAdbProvider,
  resolveAndroidTextInjector,
  resolveAndroidTouchProvider,
  resolveScopedAndroidAdbBackgroundTransport,
  resolveScopedAndroidAdbExecutor,
  runAdbExecOut,
  runAdbShell,
  withAndroidAdbProvider,
} from './adb-provider-scope.ts';
export { installAndroidAdbPackage, pullAndroidAdbFile } from './adb-transfer.ts';
export type {
  AndroidAdbExecutor,
  AndroidAdbExecutorOptions,
  AndroidAdbExecutorResult,
  AndroidAdbProcess,
  AndroidAdbProvider,
  AndroidPortReverseEndpoint,
  AndroidTextInputAction,
  AndroidTextInjectionRequest,
  AndroidTouchInjector,
} from './adb-transport.ts';
