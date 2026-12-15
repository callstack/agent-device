/**
 * What an Android build's clipboard routes answer when the owner asks.
 *
 * Read and write have separate routes on Android (#2685), so each leg is probed and admitted on
 * its own verdict:
 *
 * - The **write** leg rides `cmd clipboard`. Three states, not two, because "we could not ask" is
 *   not "it works": the build has a shell implementation, has none, or the probe got no answer.
 *   Equating unknown with supported is how `capabilities` comes to advertise a clipboard that
 *   execution then refuses.
 * - The **read** leg rides the agent-device test IME, the one component Android 10+ lets read the
 *   clipboard (the focused app or the current IME service may). Its route is present exactly while
 *   the IME is the device's active input method; every other answer — not installed, not active,
 *   not the read-capable helper version — is the route being unavailable, which is a refusal, not
 *   an empty clipboard.
 *
 * Contracts carry the typed verdict only. Turning raw adb output or device state into it is
 * Android tool knowledge and stays with the Android owner (ADR 0019: platform output parsing
 * belongs to the owning family, never to shared vocabulary).
 */
export type AndroidClipboardShellSupport = 'supported' | 'unsupported' | 'probe-failed';

/** Setup failures precede the live input-method check. */
export type AndroidClipboardReadSupport =
  | 'supported'
  | 'unsupported'
  | 'probe-failed'
  | 'setup-failed';
