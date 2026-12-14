---
title: BrowserStack
description: Drive BrowserStack App Automate sessions with agent-device.
---

Use BrowserStack App Automate to run agent-device on hosted Android and iOS devices over WebDriver. You need a BrowserStack account with App Automate access and the `@agent-device/browserstack` plugin.

## Install the plugin

Install the plugin on the host that runs the daemon.

```bash
agent-device plugins add @agent-device/browserstack
```

If the CLI prints an install command in a missing-plugin error, use that command.

The plugin is an optional npm package installed under `AGENT_DEVICE_HOME`.
After you add or update it, close open sessions and run `agent-device daemon stop`
with `--state-dir <path>` set to the state directory you use; the next device command loads the plugin.

## Set credentials and connect

Export your BrowserStack credentials, for example from CI secrets:

```bash
export BROWSERSTACK_USERNAME=...
export BROWSERSTACK_ACCESS_KEY=...
```

Connect with the platform, exact device and OS version, and app to test:

```bash
export AGENT_DEVICE_SESSION=checkout-android
agent-device connect browserstack \
  --platform android \
  --device "Google Pixel 8" \
  --provider-os-version 14.0 \
  --provider-app bs://app-id
```

`--provider-app` accepts a BrowserStack app reference such as `bs://...`, an HTTP(S) app URL, or an existing local app path. agent-device uploads a local path when it creates the hosted session.

`connect` verifies the BrowserStack credentials and the exact device/OS pair. It checks a `bs://` reference against recent uploads, and confirms that a local app file exists before saving its absolute path. A public URL is saved as-is; BrowserStack validates it when the session starts. `open` takes the app's installed package or bundle identifier, not its upload name.

If you change credentials while the daemon runs, see [Change credentials while the daemon runs](/docs/device-clouds#change-credentials-while-the-daemon-runs).

Optional labels:

```bash
--provider-project agent-device
--provider-build "$GITHUB_RUN_ID"
--provider-session-name "$GITHUB_JOB"
```

Optional device features:

```bash
--provider-device-orientation portrait   # or landscape        (alias --device-orientation)
--provider-geo-location US                                   # (alias --geo-location)
--provider-timezone New_York                                 # (alias --timezone)
--provider-appium-version 3.2.0                              # (alias --appium-version)
--provider-language Fr                                       # (alias --language)
--provider-locale Fr                                         # (alias --locale)
--provider-network-profile 4g-lte-advanced-good              # (alias --network-profile)
--provider-custom-network 1000                               # (alias --custom-network)
--provider-no-resign-app                                     # iOS only
```

Optional local tunnel, for reaching a host an IP allowlist would otherwise reject:

```bash
--provider-local
--provider-local-identifier my-tunnel
```

BrowserStack receives these values in `bstack:options` when it creates the hosted session.

- The orientation applies when the session starts. An activity without a fixed orientation, such as a Chrome Custom Tab hosting OAuth, can still open in landscape. Run `agent-device orientation portrait` after it opens if you need portrait.
- `--provider-appium-version` pins the Appium server BrowserStack runs for the session. Without it, BrowserStack runs its default Appium 1.x, and `mobile:` commands such as `deepLink` and `pressButton` need Appium 2.x or newer.
- `--provider-network-profile` and `--provider-custom-network` are mutually exclusive.
- `--provider-no-resign-app` applies to iOS only. BrowserStack re-signs uploaded iOS apps with its provisioning profile, which strips entitlements; opt out when testing entitlement-dependent features such as push notifications.
- `--provider-local` needs a [BrowserStackLocal](https://www.browserstack.com/docs/app-automate/app-percy/set-up-testing/local-testing) daemon already running. `--provider-local-identifier` must match the daemon's `--local-identifier`, and is rejected without `--provider-local` — BrowserStack ignores it on a non-local session, so the session would run untunneled with no error.

### Reaching a host that resolves publicly

BrowserStack Local only tunnels hosts it cannot resolve publicly. An API that is allowlisted but has
public DNS still egresses from BrowserStack's network and stays unreachable. Start the daemon with
`--force-local` so every request goes through the tunnel:

```bash
BrowserStackLocal --key "$BROWSERSTACK_ACCESS_KEY" \
  --local-identifier my-tunnel --force-local --daemon start
```

This is a property of the daemon, not of the session: BrowserStack rejects session creation when a
`forceLocal` capability is sent, so there is no `--provider-force-local` flag.

## Run a session from the CLI

```bash
export BROWSERSTACK_USERNAME=...
export BROWSERSTACK_ACCESS_KEY=...
export AGENT_DEVICE_SESSION=checkout-android

agent-device connect browserstack \
  --platform android \
  --device "Google Pixel 8" \
  --provider-os-version 14.0 \
  --provider-app bs://app-id \
  --provider-project agent-device \
  --provider-build "$GITHUB_RUN_ID"

agent-device open com.example.app
# Prints the first interactive snapshot; refs vary.
agent-device click 'label="Continue"'
agent-device close
agent-device artifacts --json
agent-device disconnect
```

To drive BrowserStack only through MCP, see [Use a provider only through MCP](/docs/device-clouds#use-a-provider-only-through-mcp).

## Use the Node.js client

Configure the client directly when your Node.js process manages the BrowserStack credentials and selectors instead of a saved CLI connection profile:

```ts
import { createAgentDeviceClient, ensureDaemon } from 'agent-device';

await ensureDaemon();
const client = createAgentDeviceClient({
  session: 'checkout-android',
  leaseProvider: 'browserstack',
  providerOsVersion: '14.0',
  providerApp: 'bs://app-id',
  providerProject: 'agent-device',
  providerBuild: process.env.GITHUB_RUN_ID,
});

// An open with an app returns its first interactive snapshot in `opened.snapshot`.
const opened = await client.apps.open({
  app: 'com.example.app',
  platform: 'android',
  device: 'Google Pixel 8',
});
console.log(opened.snapshot ?? opened.initialSnapshotError);
await client.interactions.click({ selector: 'label="Continue"' });
const closed = await client.sessions.close();
const providerSessionId = closed.provider?.providerSessionId;

if (providerSessionId) {
  const artifacts = await client.sessions.artifacts({
    provider: 'browserstack',
    providerSessionId,
  });
  if ('cloudArtifacts' in artifacts) console.log(artifacts.cloudArtifacts);
}
```

## Get artifacts and troubleshoot

After `close`, BrowserStack can return session video, Appium logs, device logs, dashboard URLs, and public URLs. The provider session ID is the WebDriver session ID. See [Retrieve artifacts after close](/docs/device-clouds#retrieve-artifacts-after-close).

BrowserStack errors distinguish rejected credentials, an unavailable device/OS pair, a missing `bs://` upload, and a missing local app file.

To enter text, see [Fill text on hosted WebDriver sessions](/docs/device-clouds#fill-text-on-hosted-webdriver-sessions).

Endpoints that receive credentials must use HTTPS. HTTP is accepted on loopback, or when `AGENT_DEVICE_ALLOW_INSECURE_TRANSPORT=1` is set. Redirects from credentialed requests are refused.
