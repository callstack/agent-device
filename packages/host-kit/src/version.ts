export {
  compareVersions,
  coreUpdateCommand,
  findProjectRoot,
  isNewerVersion,
  readVersion,
  updateDistTag,
} from './internal/version.ts';
export { DAEMON_SOURCE_ENTRY, isSourceCheckoutProjectRoot } from './internal/project-root.ts';
