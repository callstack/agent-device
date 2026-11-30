export function requireSafeRelativePath(relativePath) {
  if (
    typeof relativePath !== 'string' ||
    relativePath.split('/').some((part) => !part || part === '.' || part === '..') ||
    relativePath.includes('\\') ||
    Array.from(relativePath).some((char) => char.charCodeAt(0) < 32)
  ) {
    throw new Error(`Unsafe local runner path: ${relativePath}`);
  }
  return relativePath;
}

const productKeys = new Set([
  'ProductPaths',
  'DependentProductPaths',
  'TestHostPath',
  'TestBundlePath',
  'UITargetAppPath',
]);

const environmentKeys = [
  'EnvironmentVariables',
  'TestingEnvironmentVariables',
  'UITargetAppEnvironmentVariables',
];

// Xcode inserts the Main Thread Checker from the build host's mounted simulator runtime.
const mainThreadChecker =
  /^\/.*\.simruntime\/Contents\/Resources\/RuntimeRoot\/usr\/lib\/libMainThreadChecker\.dylib$/;

/**
 * Returns the xctestrun to ship in the local runner archive. Xcode's coverage metadata names
 * the build host's source directory, the Main Thread Checker path names its simulator runtime
 * mount, and a TESTROOT on the canonical macOS path carries a `/private` prefix. Throws if the
 * returned plist still names a host-absolute or unsafe path.
 */
export function portableXctestrun(xctestrun) {
  const portable = normalizeTestRoot(xctestrun);
  for (const info of portable.CodeCoverageBuildableInfos ?? []) {
    delete info.SourceFilesCommonPathPrefix;
  }
  for (const configuration of portable.TestConfigurations ?? []) {
    for (const target of configuration.TestTargets ?? []) dropMainThreadChecker(target);
  }
  validateXctestrunPaths(portable);
  return portable;
}

function normalizeTestRoot(value) {
  if (Array.isArray(value)) return value.map(normalizeTestRoot);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, normalizeTestRoot(item)]),
    );
  }
  return typeof value === 'string'
    ? value.replaceAll('/private__TESTROOT__/', '__TESTROOT__/')
    : value;
}

function dropMainThreadChecker(target) {
  for (const environmentKey of environmentKeys) {
    const environment = target[environmentKey];
    if (typeof environment?.DYLD_INSERT_LIBRARIES !== 'string') continue;
    const kept = environment.DYLD_INSERT_LIBRARIES.split(':').filter(
      (item) => !mainThreadChecker.test(item),
    );
    if (kept.length) environment.DYLD_INSERT_LIBRARIES = kept.join(':');
    else delete environment.DYLD_INSERT_LIBRARIES;
  }
}

function validateXctestrunPaths(value, key) {
  if (Array.isArray(value)) {
    for (const item of value) validateXctestrunPaths(item, key);
  } else if (value && typeof value === 'object') {
    for (const [name, item] of Object.entries(value)) validateXctestrunPaths(item, name);
  } else if (typeof value === 'string') {
    validateXctestrunPathValue(value, key);
  }
}

function validateXctestrunPathValue(value, key) {
  if (productKeys.has(key)) {
    const reference = /^__(?:TESTROOT|TESTHOST)__\/([^:]+)$/.exec(value);
    if (!reference) throw new Error(`Non-relocatable xctestrun product reference: ${key}`);
    requireSafeRelativePath(reference[1]);
    return;
  }
  for (const item of value.split(':')) {
    if (
      item.startsWith('/') &&
      !(key === 'DYLD_INSERT_LIBRARIES' && item === '/usr/lib/libRPAC.dylib')
    ) {
      throw new Error(`Absolute path in xctestrun: ${key}`);
    }
    const reference = /^__[A-Z_]+__\/(.*)$/.exec(item);
    if (reference) requireSafeRelativePath(reference[1]);
  }
}
