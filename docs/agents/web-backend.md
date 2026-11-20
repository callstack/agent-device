# Web Backend

The `@agent-device/web` plugin uses managed `agent-browser`.

- Before web automation, install `@agent-device/web`.
- For backend setup and the health check, follow `agent-device help web`.
- Runtime commands use the managed backend at `tools/agent-browser/<version>` in the state directory.
- Only `web setup` installs the backend.
- If the backend is absent, return the setup hint.
- Only `runManagedAgentBrowser` executes the backend's declared JavaScript entry with the current Node runtime.
- Do not use the `node_modules/.bin` shim.

Do not expose direct `agent-browser` commands.
Use `web network dump` to adapt `agent-browser network requests` to agent-device network evidence.
Keep these operations out of the web surface:

- Browser-specific network routing/interception/HAR.
- CDP.
- React web.
- Tabs.
- Downloads.
- Auth vaults.
- Profiling.
