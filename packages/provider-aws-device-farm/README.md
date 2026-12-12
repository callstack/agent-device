# AWS Device Farm for agent-device

Install the plugin on the daemon host.

```sh
agent-device plugins add @agent-device/aws-device-farm
```

Run `agent-device help remote` to see the install command for your CLI.

Configure AWS CLI credentials and connect using your Device Farm project and device ARNs. See the [AWS Device Farm guide](https://agent-device.dev/docs/aws-device-farm).

## Migrating from `connection-verification`

The package no longer exports `@agent-device/aws-device-farm/connection-verification`. Run `agent-device connect aws-device-farm` with your connection options to verify access. Plugin hosts can import the default factory from `@agent-device/aws-device-farm/agent-device` and call `connection.verify({ flags, env, host })` on its provider contribution. Pass the resolved connection flags.
