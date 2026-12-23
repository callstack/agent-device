# AWS Device Farm for agent-device

Install the plugin on the daemon host.

```sh
agent-device plugins add @agent-device/aws-device-farm
```

Run `agent-device help remote` to see the install command for your CLI.

Configure AWS CLI credentials and connect using your Device Farm project and device ARNs. See the [AWS Device Farm guide](https://agent-device.dev/docs/aws-device-farm).

## Migrating from `connection-verification`

The package no longer exports `@agent-device/aws-device-farm/connection-verification`.
To verify access and save the connection, run `agent-device connect aws-device-farm` with your connection options.
To verify only, import the default factory from `@agent-device/aws-device-farm/agent-device` as `factory`.
Read `const { connection } = factory().contributes[0]` and check that it exists. Then call `await connection.verify({ flags, env, host })` with the resolved flags and plugin host.
