set -eu
cd "$(dirname "$0")"
mkdir -p FlowFixture.app
python3 - <<'PY'
import plistlib
with open('FlowFixture.app/Info.plist','wb') as f:
 plistlib.dump(dict(CFBundleName='FlowFixture',CFBundleDisplayName='FlowFixture', CFBundleIdentifier='dev.agentdevice.flowfixture27',CFBundleVersion='1',CFBundleShortVersionString='1.0',CFBundleExecutable='FlowFixture',CFBundlePackageType='APPL',CFBundleSupportedPlatforms=['iPhoneSimulator'],MinimumOSVersion='26.0',UIDeviceFamily=[1],UILaunchScreen={},UISupportedInterfaceOrientations=['UIInterfaceOrientationPortrait','UIInterfaceOrientationLandscapeLeft','UIInterfaceOrientationLandscapeRight'],UIApplicationSceneManifest=dict(UIApplicationSupportsMultipleScenes=False,UISceneConfigurations=dict(UIWindowSceneSessionRoleApplication=[dict(UISceneConfigurationName='Default',UISceneDelegateClassName='SceneDelegate')]))),f)
PY
xcrun --sdk iphonesimulator clang -target arm64-apple-ios26.0-simulator -Wall -Werror -fobjc-arc -framework UserNotifications -framework WebKit -framework UniformTypeIdentifiers -framework UIKit -framework Foundation -framework CoreGraphics main.m -o FlowFixture.app/FlowFixture
codesign --force --sign - FlowFixture.app
codesign --verify FlowFixture.app
otool -L FlowFixture.app/FlowFixture
