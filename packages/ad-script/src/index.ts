export { parseReplayScriptDetailed, readReplayScriptMetadata } from './internal/script.ts';
export type { ReplayScriptMetadata } from '@agent-device/contracts/replay-script-data';

export { resolveDeclaredScriptPlatform } from './internal/open-script.ts';

export {
  appendScriptSeriesFlags,
  commandWithoutQuotedText,
  formatDivergenceActionLabel,
  formatScriptArg,
  formatScriptStringLiteral,
  isClickLikeCommand,
  isTouchTargetCommand,
  positionalsWithoutTypedText,
  SCRIPT_FLAG_COMMANDS,
  scriptFlagEntries,
  stripRecordedRefGeneration,
} from './internal/script-utils.ts';

export {
  formatPortableActionLine,
  formatTargetAnnotationLines,
} from './internal/script-formatting.ts';

export {
  parseTargetAnnotationV1Payload,
  serializeRawTargetAnnotationV1,
  truncateToUtf8Bytes,
  utf8ByteLength,
  TARGET_ANNOTATION_MAX_ANCESTRY,
  TARGET_ANNOTATION_MAX_FIELD_BYTES,
  TARGET_ANNOTATION_MAX_PAYLOAD_BYTES,
} from './internal/target-annotation-serde.ts';

export {
  annotationLocalIdentity,
  demoteNonUniqueLocalIdentity,
  firstAncestryMismatch,
  idMatchCountInTree,
  identityFieldMismatches,
  localIdentitiesEqual,
  matchesAncestryPrefix,
  matchesLocalIdentity,
  nodeRectByIdentity,
  readNodeLocalIdentity,
  readNodeStructuralDenotation,
  siblingOrdinal,
  structuralDenotationsEqual,
} from './internal/target-annotation-identity.ts';
export type { LocalIdentity } from './internal/target-annotation-identity.ts';

export { classifyTargetBindingMatch } from './internal/target-annotation-classification.ts';

export {
  buildReplayVarScope,
  collectReplayScrubbableVarValues,
  collectReplayShellEnv,
  escapeReplayAction,
  parseReplayCliEnvEntries,
  readReplayCliEnvEntries,
  readReplayShellEnvSource,
  resolveReplayAction,
} from './internal/vars.ts';

export {
  isMaestroYamlPath,
  isReplayBackendId,
  maestroBackendRequiredMessage,
  resolveReplayFormat,
  unsupportedReplayBackendMessage,
  type ReplayBackendId,
  type ReplayFormat,
} from './internal/format.ts';

export {
  inferFillText,
  isSensitiveFillText,
  readRecordedInputVariableName,
  recordedInputPlaceholder,
  sensitiveFillPlaceholder,
  validateRecordedInputVariableName,
} from './internal/recorded-input.ts';

export {
  buildAncestryChain,
  buildIndexMap,
  filterIdentitySet,
} from './internal/target-evidence-tree.ts';

export { parseReplayInput } from './internal/replay-input.ts';
