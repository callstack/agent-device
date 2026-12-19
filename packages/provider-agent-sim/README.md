# agent-sim on Linux

This experimental provider connects agent-device to an existing [agent-sim](https://github.com/Developing-Gamer/agent-sim) phone on Linux. It uses the local agent-sim CLI for app launch and termination, accessibility snapshots, taps, long presses and screenshots. It leaves boot, app installation and shutdown to agent-sim.

## Try it from a checkout

Use a trusted local Linux host with Node.js, the repository's pinned pnpm version and agent-sim on the daemon's PATH. Start one test phone with agent-sim and check its name with `agent-sim status`. The example uses phone `p` and an English Settings app. The package is private. Build both the CLI and the local plugin from the same checkout.

From the repository root, create a separate plugin store and daemon for the test.

```sh
pnpm install --frozen-lockfile
pnpm build
export AGENT_DEVICE_HOME="$(mktemp -d)"
export AGENT_DEVICE_STATE_DIR="$AGENT_DEVICE_HOME/state"
export AGENT_DEVICE_SESSION=sim-test
pnpm --dir packages/provider-agent-sim pack --pack-destination "$AGENT_DEVICE_HOME"
node bin/agent-device.mjs plugins add "$AGENT_DEVICE_HOME/agent-device-agent-sim-0.0.0.tgz"
node bin/agent-device.mjs connect agent-sim --device p
node bin/agent-device.mjs open com.apple.Preferences
node bin/agent-device.mjs snapshot -i
```

Find General in the last snapshot. Replace `@e2` below with its current agent-device reference. Each CLI assigns its own references. Use one controller at a time so another process cannot change the screen between a read and a press.

```sh
node bin/agent-device.mjs press @e2
node bin/agent-device.mjs wait text About
node bin/agent-device.mjs snapshot -i
node bin/agent-device.mjs screenshot ./general.png
node bin/agent-device.mjs close
node bin/agent-device.mjs disconnect
node bin/agent-device.mjs daemon stop
agent-sim status
```

Check that the screenshot shows General and the phone is still running. Disconnect releases the lease. A lease is exclusive inside its daemon.

## Scope

- The provider reads a flat accessibility list. It measures the screen with a scale-one screenshot sent to the null device. It reuses that size until the orientation changes or the lease ends. The list has no hierarchy depth. A control with a separate activation point gets a one-point target centered there. Screenshot pixels correspond to screen points.
- Opening an app requires its installed bundle ID. Deep links, app uploads, text entry, scrolling and XCTest runner operations are unavailable.
- The provider requires a running phone. If you omit the name, exactly one phone must be running. Connecting does not change the default Apple discovery path.
