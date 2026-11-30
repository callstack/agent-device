# @agent-device/revyl

Use [Revyl](https://revyl.com) cloud iOS simulators and Android emulators with
[agent-device](https://agent-device.dev). You need a Revyl API key. Revyl issues keys to its
customers; a partner integration gets one through Revyl's partner program.

```sh
npm install -g agent-device
agent-device plugins add @agent-device/revyl
```

On the daemon host, configure the exact storage origins that may receive builds. If the daemon is
already running, stop it so the next command starts it with the new policy:

```sh
export REVYL_ARTIFACT_ORIGINS=https://your-revyl-storage.example
agent-device daemon stop
```

```sh
export REVYL_API_KEY=your-api-key
export AGENT_DEVICE_SESSION=checkout-ios
agent-device connect revyl --platform ios
agent-device install com.example.app ./build/MyApp.app
agent-device open com.example.app
agent-device snapshot -i
agent-device close
agent-device disconnect
```

See the [Revyl guide](https://agent-device.dev/docs/revyl) for setup and supported operations.
See [SECURITY.md](./SECURITY.md) for the artifact storage trust boundary.
To update the plugin, run `agent-device plugins update @agent-device/revyl`.

After you add or update the plugin, close your sessions and run `agent-device daemon stop` before reconnecting.

## Use it from JavaScript

The package default-exports a plugin factory. Pass credentials as options, or leave them out to read
`REVYL_API_KEY`, the optional `REVYL_API_URL`, and `REVYL_ARTIFACT_ORIGINS` from the environment.
The artifact value is a comma-separated list of exact HTTPS origins configured by the operator.
It is required before `install` uploads a local build. Obtain the origins from your Revyl
administrator or egress policy. Do not copy a full presigned URL into it.

```js
import revyl from '@agent-device/revyl';

const plugin = revyl({
  apiKey: 'your-api-key',
  artifactOrigins: ['https://your-revyl-storage.example'],
});
```

Pass that object to a host you start yourself, and drive the device with its client:

```js
import { startAgentDevice } from 'agent-device';
import revyl from '@agent-device/revyl';

const host = await startAgentDevice({
  stateDir: './.my-app/agent-device-state',
  plugins: [
    revyl({
      apiKey: 'your-api-key',
      artifactOrigins: ['https://your-revyl-storage.example'],
    }),
  ],
});
// host.client drives the device; await host.close() when you are done.
```

Credentials passed as options are used instead of the environment variables, and the daemon does not
compare them with your shell. Each option replaces only its own variable: passing `apiUrl` alone still
reads `REVYL_API_KEY` from the environment. The `artifactOrigins` option replaces
`REVYL_ARTIFACT_ORIGINS`; an empty array admits no storage origin.
