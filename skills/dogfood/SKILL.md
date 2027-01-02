---
name: dogfood
description: Systematically explore and test a mobile app on iOS/Android with agent-device to find bugs, UX issues, and other problems. Use when asked to dogfood, QA, exploratory test, find issues, bug hunt, or test this app on mobile.
allowed-tools: Bash(agent-device:*), Bash(npx agent-device:*)
---

# Dogfood

For one device, stay in dogfood. If the user requests parallel or multi-device exploration, use `swarm-verify`. If it is missing, share the [setup guide](https://agent-device.dev/docs/agent-setup#test-apps-in-parallel). Do not install it automatically.

Router for exploratory QA. Private setup before using this skill:

```bash
agent-device --version
```

If that fails, stop and tell the user to expose a trusted `agent-device` binary on PATH or approve an exact-version npm command. This skill intentionally keeps allowed tools restricted to `agent-device` and `npx agent-device`.

Require `agent-device >= 0.14.0`; older CLIs lack these help topics. If older, stop and tell the user to upgrade the trusted install or approve an exact-version npm command. Do not run `npm install -g agent-device@latest` or `npx -y agent-device@latest` autonomously, and do not include version/upgrade commands in final plans.

Read current CLI guidance:

```bash
agent-device help dogfood
```

Loop: open app (prints the first snapshot) -> screenshot -> explore flows -> capture evidence per issue -> close (plain close also stops a local simulator or emulator your open booted unless daemon policy denies `device-shutdown`; inspect warnings for a local device kept running). When the emulator process its own open launched is gone or cannot be verified, plain close leaves the emulator running and warns.

On the first screen, and after a screen changes meaningfully, run `agent-device audit` when the target supports snapshots. Report its findings as accessibility findings.

Target app is required; infer platform or ask. Findings must come from runtime behavior, not source reads. Let `help dogfood` provide exact report shape, evidence commands, and current workflow guidance.
