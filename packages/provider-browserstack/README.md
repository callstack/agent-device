# @agent-device/browserstack

Use BrowserStack App Automate Android and iOS devices with [agent-device](https://agent-device.dev).
You need a BrowserStack account with App Automate access.

Install the plugin on the daemon host, then connect with your BrowserStack credentials.

```sh
agent-device plugins add @agent-device/browserstack
export BROWSERSTACK_USERNAME=your-username
export BROWSERSTACK_ACCESS_KEY=your-access-key
agent-device connect browserstack --session checkout-android --platform android --device "Google Pixel 8" --provider-os-version 14.0 --provider-app bs://app-id
```

Run `agent-device help remote` to see the install command for your CLI.

See the [BrowserStack guide](https://agent-device.dev/docs/browserstack) for setup and supported operations.

After you add or update the plugin, close your sessions and run `agent-device daemon stop --state-dir <path>` for your daemon before reconnecting.

## Use it from JavaScript

Run this in the same shell as the CLI commands above so the daemon can read
`BROWSERSTACK_USERNAME` and `BROWSERSTACK_ACCESS_KEY`. The example uses the CLI's default state directory. If you
passed `--state-dir` to the CLI, pass the same `stateDir` to both calls.

```js
import { createAgentDeviceClient, ensureDaemon } from 'agent-device';

await ensureDaemon();
const client = createAgentDeviceClient({ session: 'checkout-android' });
console.log(await client.sessions.list());
```

## Migrating from `connection-verification`

The package no longer exports `@agent-device/browserstack/connection-verification`.
To verify access and save the connection, run `agent-device connect browserstack` with your connection options.
To verify only, import the default factory from `@agent-device/browserstack/agent-device` as `factory`.
Read `const { connection } = factory().contributes[0]` and check that it exists. Then call `await connection.verify({ flags, env, host })` with the resolved flags and plugin host.
