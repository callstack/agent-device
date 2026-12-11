# @agent-device/router

The vendor plugins that [DeviceRouter](https://agent-device.dev/router) can route to, in one
package. `agent-device connect cloud` installs it and keeps its vendor plugins installed,
so you do not need to install it yourself:

```sh
npm install -g agent-device
agent-device auth login
agent-device connect cloud --platform ios --session quickstart
agent-device disconnect --session quickstart
```

The package depends on the hosted vendor plugins `@agent-device/adc`, `@agent-device/limrun` and
`@agent-device/revyl` at the same release as agent-device, and on `@run-cloud/agent-device` at a
release the maintainers vetted. Installing it adds each vendor that is not installed yet as its
own plugin. A vendor you already installed keeps its version.

If `connect cloud` cannot install the package, it prints the command to run. Copy it as printed:
a source build adds a release tag to it. Removing a single vendor is not supported while
`connect cloud` keeps the package installed, because the next connect installs it again.

After plugins change, close your sessions and run `agent-device daemon stop` before reconnecting.
If you run the daemon with `--state-dir`, pass the same `--state-dir` to `daemon stop`.

See [Device clouds](https://agent-device.dev/docs/device-clouds#devicerouter) for the full
DeviceRouter workflow.
