# Lease device specifications

A proxy lease can name a device spec beside platform, target, and device: `osVersion`, `imageTag`, `deviceMode`, `deviceBaseline`, `deviceNeeds`, and `physical` on `agent_device.lease.allocate`.
Only a backend in front of the daemon, such as simlock, can pick a device by these keys.
A daemon cannot pick by them.
If a daemon ignored them, a request would run on a device that it did not ask for.
Thus, a daemon refuses every request that names a non-blank `osVersion`, `imageTag`, `deviceMode` or `deviceBaseline`, a non-empty `deviceNeeds` list, or `physical: true`, before admission and before a lease is recorded.
The refusal is `UNSUPPORTED_OPERATION` with `details.reason: 'device-spec-unsupported'` and `details.keys`.
This applies to a local daemon and to a daemon behind `agent-device proxy`.
A blank `osVersion`, `imageTag`, `deviceMode` or `deviceBaseline` and `physical: false` name nothing, so a daemon accepts them.
`deviceMode` (`slim` or `full`) chooses how much of an iOS simulator the backend keeps running; the backend validates the value.
`deviceBaseline` names a saved, prepared device state that the backend restores on the leased device; the backend validates the name.
`deviceNeeds` lists the features a slim simulator must keep running. An empty list names no features. The backend validates the names.
For a non-empty list, a backend reports the confirmed feature set in `lease.device.needs`.
Without a matching acknowledgment, Agent Device refuses the grant with `device-spec-unsupported`.
A known mismatch on a reused lease returns `CONNECTION_DEVICE_CONFLICT`.
Order does not matter, and refusals do not release an explicitly reused lease.
In the SDK, pass `deviceNeeds` to `leases.allocate`, not to an app command.
The CLI consumes `--device-needs` during proxy allocation before sending the app command.
A named value is used as given, without trimming.
A value of another type is refused with `INVALID_ARGS`, `details.reason: 'device-spec-invalid'`, and `details.keys`.
`readLeaseDeviceSpec` is the one decision on these rules, for CLI flags, the SDK, MCP, and the daemon.
A remote config file first applies the value rules of every config key: a string must be non-empty, and a boolean also accepts a boolean string such as `"true"`.
The backend that honours the spec strips the keys before it forwards the allocation, and echoes the granted device on the lease as `lease.device` (`model`, `osVersion`, `imageTag?`, `deviceMode?`, `baseline?`, `physical`).
`deviceKey` stays the identity of the lease; `lease.device` is the proof that the spec was understood.
The CLI proxy applies the returned-device checks in [`src/cli/commands/proxy-lease-device.ts`](../../../src/cli/commands/proxy-lease-device.ts).
For a spec request, if a new lease has no `lease.device`, the CLI proxy releases the lease and fails with `UNSUPPORTED_OPERATION` and `details.reason: 'device-spec-unsupported'`.
If the release returns, the error's `details.released` reports its result.
If the release fails, `details.leaseRollback` records the failure.
If the allocation explicitly reports reuse (`created: false`), the CLI proxy returns the same error without a release or `details.released`.
For a `full` request, a reported `slim` grant has the same result as a missing `lease.device`.
For a `slim` request, a `full` grant is accepted.
A lease that reports no mode is accepted, but the mode is not confirmed.
A backend reports a restored baseline as `lease.device.baseline` (`name`, and `version`, a positive integer).
For a new lease allocated with `deviceBaseline`, a reported `baseline.name` that is not the requested name has the same result as a missing `lease.device`.
For a later command on a live lease, every spec key the command names must equal the value used to allocate the lease.
For `deviceNeeds`, feature names can appear in any order.
If a named key differs, the command fails with `CONNECTION_DEVICE_CONFLICT`.
A key the command omits keeps the lease's value.
