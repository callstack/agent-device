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
const mainThreadChecker = /^\/.*\/usr\/lib\/libMainThreadChecker\.dylib$/;

/**
 * Returns the plutil edits that make an xctestrun launchable on another host: Xcode's
 * coverage metadata names the build host's source directory, and the Main Thread Checker
 * path names its simulator runtime mount. Throws if the edited plist still names a
 * host-absolute or unsafe path.
 */
export function portableXctestrunEdits(xctestrun) {
  const portable = structuredClone(xctestrun);
  const edits = [];
  if ('CodeCoverageBuildableInfos' in portable) {
    delete portable.CodeCoverageBuildableInfos;
    edits.push({ keyPath: 'CodeCoverageBuildableInfos' });
  }
  for (const [c, configuration] of (portable.TestConfigurations ?? []).entries()) {
    for (const [t, target] of (configuration.TestTargets ?? []).entries()) {
      for (const environmentKey of environmentKeys) {
        const environment = target[environmentKey];
        const libraries = environment?.DYLD_INSERT_LIBRARIES;
        if (typeof libraries !== 'string') continue;
        const kept = libraries.split(':').filter((item) => !mainThreadChecker.test(item));
        if (kept.join(':') === libraries) continue;
        const keyPath = `TestConfigurations.${c}.TestTargets.${t}.${environmentKey}.DYLD_INSERT_LIBRARIES`;
        if (kept.length) {
          environment.DYLD_INSERT_LIBRARIES = kept.join(':');
          edits.push({ keyPath, value: environment.DYLD_INSERT_LIBRARIES });
        } else {
          delete environment.DYLD_INSERT_LIBRARIES;
          edits.push({ keyPath });
        }
      }
    }
  }
  validateXctestrunPaths(portable);
  return edits;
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
    // Xcode emits a /private prefix for a TESTROOT on the canonical macOS path.
    const portable = item.replace(/^\/private(?=__TESTROOT__\/)/, '');
    if (
      portable.startsWith('/') &&
      !(key === 'DYLD_INSERT_LIBRARIES' && portable === '/usr/lib/libRPAC.dylib')
    ) {
      throw new Error(`Absolute path in xctestrun: ${key}`);
    }
    const reference = /^__[A-Z_]+__\/(.*)$/.exec(portable);
    if (reference) requireSafeRelativePath(reference[1]);
  }
}
