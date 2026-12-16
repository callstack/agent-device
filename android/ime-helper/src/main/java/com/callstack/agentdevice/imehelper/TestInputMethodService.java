package com.callstack.agentdevice.imehelper;

import android.Manifest;
import android.app.AppOpsManager;
import android.app.KeyguardManager;
import android.content.BroadcastReceiver;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.inputmethodservice.InputMethodService;
import android.os.Build;
import android.os.Process;
import android.provider.Settings;
import android.util.Base64;
import android.util.Log;
import android.view.View;
import android.view.inputmethod.InputBinding;
import android.view.inputmethod.InputConnection;
import java.nio.charset.StandardCharsets;

/**
 * Minimal headless test IME for agent-device: renders no input view, injects text over a broadcast
 * channel gated by a broadcastPermission only adb shell / privileged callers hold. Treats every
 * broadcast extra as untrusted input.
 *
 * <p>Protocol {@code android-ime-helper-v2} answers every known action with an ordered result
 * ({@link BroadcastReceiver#goAsync()} + {@code setResult}), so `am broadcast` prints
 * `Broadcast completed: result=&lt;code&gt;, data="..."` and the host can tell an accepted, attempted
 * dispatch from a dropped one. Edits report lengths. A clipboard read returns base64-encoded
 * UTF-8 text in the result data. {@code result=0} is reserved: it is what the transport prints when no receiver
 * answered, so a live receiver never reports it for a known action. An ack proves attempted dispatch
 * (and the {@code commitText} return), not final field content — editors may transform text.
 */
public class TestInputMethodService extends InputMethodService {
  private static final String TAG = "AgentDeviceTestIME";
  private static final String PROTOCOL = "android-ime-helper-v2";

  public static final String ACTION_INPUT_TEXT =
      "com.callstack.agentdevice.imehelper.ACTION_INPUT_TEXT";
  public static final String ACTION_INPUT_TEXT_B64 =
      "com.callstack.agentdevice.imehelper.ACTION_INPUT_TEXT_B64";
  public static final String ACTION_CLEAR_TEXT =
      "com.callstack.agentdevice.imehelper.ACTION_CLEAR_TEXT";
  // The clipboard read (#2685): the one route that satisfies Android 10+'s clipboard gate is the
  // current input method service, which this IME is while it is active. Its ack is the only one
  // that carries payload — the primary-clip text, base64 — because that is the read's whole answer.
  public static final String ACTION_READ_CLIPBOARD_B64 =
      "com.callstack.agentdevice.imehelper.ACTION_READ_CLIPBOARD_B64";
  public static final String EXTRA_TEXT = "text";
  public static final String EXTRA_PROTOCOL = "protocol";

  // Finite result-code set, all non-zero; 0 means "no receiver answered" at the transport.
  static final int RESULT_COMMITTED = 1; // commitText returned true: attempted dispatch
  static final int RESULT_COMMIT_RETURNED_FALSE = 2;
  static final int RESULT_NO_INPUT_CONNECTION = 3;
  static final int RESULT_REJECTED_PAYLOAD = 4; // too large / malformed / unknown action
  static final int RESULT_PROTOCOL_MISMATCH = 5;
  static final int RESULT_CLIPBOARD_INDETERMINATE = 6;
  static final int RESULT_CLIPBOARD_IME_CHANGED = 7;

  // The sentinel {@link #clipboardReadRouteDenial} returns for a confirmed IME switch, kept
  // distinct from every denial detail so {@link #reportClipboardRouteDenial} can answer code 7.
  private static final String IME_CHANGED = "ime-changed";

  // Senders must hold this to reach the receiver. adb shell (uid 2000) holds it — a co-installed
  // third-party app cannot be granted a signature|privileged permission, so it cannot inject text.
  private static final String REQUIRED_SENDER_PERMISSION = Manifest.permission.WRITE_SECURE_SETTINGS;

  // Declared upper bound on a single broadcast payload: 64_000 base64 chars decode to at most
  // 48_000 UTF-8 bytes. Measured on-device (Pixel 7, API 36): payloads up to 64_000 chars are
  // delivered and committed; the adb-shell channel itself breaks ("error: closed") between
  // 65_000 and 66_000 chars, so this declared bound is the binding per-dispatch limit and the
  // host chunks below it. Never truncate to fit: over-cap payloads are rejected with a result code.
  private static final int MAX_BASE64_LENGTH = 64_000;
  private static final int MAX_TEXT_BYTES = MAX_BASE64_LENGTH / 4 * 3;

  private BroadcastReceiver receiver;

  @Override
  public void onCreate() {
    super.onCreate();
    receiver =
        new BroadcastReceiver() {
          @Override
          public void onReceive(Context context, Intent intent) {
            // Keep editor access on the receiver's main thread, where the IME owns its connection.
            final BroadcastReceiver.PendingResult pending = goAsync();
            try {
              handleAction(intent, pending);
            } catch (Throwable error) {
              // A malformed broadcast must never crash the IME process and strand the field.
              Log.w(TAG, "handleAction failed: " + error.getClass().getSimpleName());
              pending.setResult(RESULT_REJECTED_PAYLOAD, "error", null);
            } finally {
              pending.finish();
            }
          }
        };
    IntentFilter filter = new IntentFilter();
    filter.addAction(ACTION_INPUT_TEXT);
    filter.addAction(ACTION_INPUT_TEXT_B64);
    filter.addAction(ACTION_CLEAR_TEXT);
    filter.addAction(ACTION_READ_CLIPBOARD_B64);
    // Register the receiver in the running IME process (so getCurrentInputConnection() is live)
    // but require REQUIRED_SENDER_PERMISSION of every sender. On API 33+ the receiver must also be
    // flagged exported to accept out-of-app broadcasts; the permission is the actual trust gate.
    if (Build.VERSION.SDK_INT >= 33) {
      // exported: shell cannot deliver explicit broadcasts to non-exported components on API 36+;
      // do not switch to RECEIVER_NOT_EXPORTED — WRITE_SECURE_SETTINGS is what keeps other apps out.
      registerReceiver(
          receiver, filter, REQUIRED_SENDER_PERMISSION, null, Context.RECEIVER_EXPORTED);
    } else {
      registerReceiver(receiver, filter, REQUIRED_SENDER_PERMISSION, null);
    }
    Log.i(TAG, "onCreate: permission-gated receiver registered");
  }

  @Override
  public void onDestroy() {
    if (receiver != null) {
      unregisterReceiver(receiver);
      receiver = null;
    }
    super.onDestroy();
  }

  private void handleAction(Intent intent, BroadcastReceiver.PendingResult pending) {
    String action = intent.getAction();
    if (action == null) {
      pending.setResult(RESULT_REJECTED_PAYLOAD, "no-action", null);
      return;
    }
    if (!isKnownAction(action)) {
      pending.setResult(RESULT_REJECTED_PAYLOAD, "unknown-action", null);
      Log.w(TAG, "handleAction: unknown action");
      return;
    }
    if (!isProtocolAcceptable(intent)) {
      pending.setResult(RESULT_PROTOCOL_MISMATCH, "protocol", null);
      Log.w(TAG, "handleAction: rejected " + action + ", protocol mismatch");
      return;
    }

    if (ACTION_CLEAR_TEXT.equals(action)) {
      InputConnection clearIc = getFocusedEditorConnection();
      if (clearIc == null) {
        pending.setResult(RESULT_NO_INPUT_CONNECTION, "no-input-connection", null);
        Log.w(TAG, "clearText: no current input connection");
        return;
      }
      int code = clearText(clearIc) ? RESULT_COMMITTED : RESULT_COMMIT_RETURNED_FALSE;
      pending.setResult(code, "utf16=0", null);
      Log.i(TAG, "clearText code=" + code);
      return;
    }

    if (ACTION_READ_CLIPBOARD_B64.equals(action)) {
      readClipboard(pending);
      return;
    }

    String text;
    if (ACTION_INPUT_TEXT.equals(action)) {
      text = intent.getStringExtra(EXTRA_TEXT);
      if (text == null) {
        pending.setResult(RESULT_REJECTED_PAYLOAD, "empty", null);
        Log.w(TAG, "handleAction: empty payload");
        return;
      }
      if (text.length() > MAX_TEXT_BYTES
          || text.getBytes(StandardCharsets.UTF_8).length > MAX_TEXT_BYTES) {
        pending.setResult(RESULT_REJECTED_PAYLOAD, "too-large", null);
        Log.w(TAG, "handleAction: text payload too large, rejected utf16=" + text.length());
        return;
      }
    } else {
      text = decodeBase64Text(intent.getStringExtra(EXTRA_TEXT), pending);
      if (text == null) return; // rejection already reported with a result code
    }

    InputConnection ic = getFocusedEditorConnection();
    if (ic == null) {
      pending.setResult(RESULT_NO_INPUT_CONNECTION, "no-input-connection", null);
      Log.w(TAG, "handleAction: no current input connection for " + action);
      return;
    }
    // No truncation: the host chunks within the declared byte bound; anything larger was already
    // rejected above, so a length mismatch here is a bug, not something to paper over.
    boolean commitReturn = ic.commitText(text, 1);
    int code = commitReturn ? RESULT_COMMITTED : RESULT_COMMIT_RETURNED_FALSE;
    pending.setResult(code, "utf16=" + text.length(), null);
    Log.i(TAG, "commitText code=" + code + " length=" + text.length());
  }

  /**
   * The focused editor's connection, or null when no editor is focused. commitText returns true
   * whether or not the text reaches a view, so it cannot prove a focused editor. Two cases have no
   * editor (measured on API 36): a window that gains focus with no editor starts input on the client
   * binding's placeholder connection, and an editor that loses focus in the same window leaves its
   * deactivated connection started. A deactivated connection answers getTextBeforeCursor with
   * null; a zero length reads no user text.
   */
  private InputConnection getFocusedEditorConnection() {
    InputConnection ic = getCurrentInputConnection();
    if (ic == null || !getCurrentInputStarted()) return null;
    InputBinding binding = getCurrentInputBinding();
    if (binding != null && binding.getConnection() == ic) return null;
    if (ic.getTextBeforeCursor(0, 0) == null) return null;
    return ic;
  }

  private static boolean isKnownAction(String action) {
    return ACTION_INPUT_TEXT.equals(action)
        || ACTION_INPUT_TEXT_B64.equals(action)
        || ACTION_CLEAR_TEXT.equals(action)
        || ACTION_READ_CLIPBOARD_B64.equals(action);
  }

  // Optional sanity check, not a security boundary; missing extra is accepted.
  private static boolean isProtocolAcceptable(Intent intent) {
    if (!intent.hasExtra(EXTRA_PROTOCOL)) return true;
    return PROTOCOL.equals(intent.getStringExtra(EXTRA_PROTOCOL));
  }

  /** @return decoded text, or null after reporting a rejection result code. */
  private static String decodeBase64Text(String encoded, BroadcastReceiver.PendingResult pending) {
    if (encoded == null || encoded.isEmpty()) {
      pending.setResult(RESULT_REJECTED_PAYLOAD, "empty", null);
      Log.w(TAG, "decodeBase64Text: empty payload");
      return null;
    }
    if (encoded.length() > MAX_BASE64_LENGTH) {
      pending.setResult(RESULT_REJECTED_PAYLOAD, "too-large", null);
      Log.w(TAG, "decodeBase64Text: payload too large, rejected b64Len=" + encoded.length());
      return null;
    }
    try {
      byte[] decoded = Base64.decode(encoded, Base64.DEFAULT);
      return new String(decoded, StandardCharsets.UTF_8);
    } catch (IllegalArgumentException error) {
      pending.setResult(RESULT_REJECTED_PAYLOAD, "bad-base64", null);
      Log.w(TAG, "decodeBase64Text: malformed base64 payload", error);
      return null;
    }
  }

  /**
   * Reads the primary clip as the active input method service — the route Android 10+ allows
   * (#2685) — and answers with the first explicit text item, base64 on the result data.
   * Do not coerce URIs or intents to text. A non-text clip is distinct from an empty clipboard.
   * The ack bound matches the dispatch bound: a payload above it is rejected, never truncated.
   *
   * <p>Fails closed (#2685): the Android 16 clipboard service answers a denied OP_READ_CLIPBOARD
   * app-op, a locked device, or an unestablishable access with the same {@code false}/null pair
   * a genuinely empty clipboard produces, so the pair is never accepted on its own.
   * {@link #clipboardReadRouteDenial()} must independently prove the whole route — the selected
   * IME, lock state, and the READ_CLIPBOARD app-op, read through the paths the service itself
   * uses — before a negative presence check answers `text=`, and it runs again after the pair,
   * because the device can lock or the app-op can be ignored between the preflight and the read.
   * A confirmed IME switch answers {@link #RESULT_CLIPBOARD_IME_CHANGED}; anything else denied
   * or indeterminate answers {@link #RESULT_CLIPBOARD_INDETERMINATE} with `clipboard-denied`.
   */
  private void readClipboard(BroadcastReceiver.PendingResult pending) {
    ClipboardManager clipboard;
    try {
      clipboard = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
      if (clipboard == null) {
        clipboardDenied(pending, "no-clipboard-service");
        return;
      }
      // Establish the route before any negative answer is believed: the service's denial and its
      // verified-empty state are the same false/null pair otherwise.
      String denial = clipboardReadRouteDenial();
      if (denial != null) {
        reportClipboardRouteDenial(pending, denial);
        return;
      }
      boolean hasClip = clipboard.hasPrimaryClip();
      ClipData clip;
      try {
        clip = clipboard.getPrimaryClip();
      } catch (Throwable error) {
        // A thrown access is indeterminate, never evidence of an empty or denied clip.
        Log.w(TAG, "readClipboard: getPrimaryClip threw " + error.getClass().getSimpleName());
        clipboardDenied(pending, "read-threw");
        return;
      }
      if (!hasClip) {
        // Access is established and the read-back confirms absence: a verified empty clipboard.
        if (clip != null) {
          clipboardDenied(pending, "presence-contradicted");
          return;
        }
        // The pair above was read under a decision that can go stale between the preflight and
        // these calls: the device can lock, or READ_CLIPBOARD can be ignored, after the check and
        // stay denied for both clipboard calls — the service then answers the same false/null a
        // genuinely empty clipboard produces. Revalidate through the same decision before the
        // empty answer is believed (#2685).
        String revalidation = clipboardReadRouteDenial();
        if (revalidation != null) {
          reportClipboardRouteDenial(pending, revalidation);
          return;
        }
        pending.setResult(RESULT_COMMITTED, "text=", null);
        Log.i(TAG, "readClipboard code=" + RESULT_COMMITTED + " empty");
        return;
      }
      if (clip == null || clip.getItemCount() == 0) {
        // Presence said there is a clip; the read back disagrees, so the answer is indeterminate.
        clipboardDenied(pending, "presence-contradicted");
        return;
      }
      CharSequence text = null;
      for (int i = 0; i < clip.getItemCount() && text == null; i++) {
        text = clip.getItemAt(i).getText();
      }
      if (text == null) {
        pending.setResult(RESULT_REJECTED_PAYLOAD, "clipboard-no-text", null);
        return;
      }
      String encoded =
          Base64.encodeToString(
              text.toString().getBytes(StandardCharsets.UTF_8), Base64.NO_WRAP);
      if (encoded.length() > MAX_BASE64_LENGTH) {
        pending.setResult(RESULT_REJECTED_PAYLOAD, "too-large", null);
        Log.w(TAG, "readClipboard: clipboard text too large, rejected b64Len=" + encoded.length());
        return;
      }
      pending.setResult(RESULT_COMMITTED, "text=" + encoded, null);
      Log.i(TAG, "readClipboard code=" + RESULT_COMMITTED + " b64Len=" + encoded.length());
    } catch (Throwable error) {
      // A framework call outside these guards (service lookup, settings read) threw: the access
      // is indeterminate, and the failure must stay distinguishable from any answered state.
      Log.w(TAG, "readClipboard: failed " + error.getClass().getSimpleName());
      clipboardDenied(pending, "handler-threw");
    }
  }

  /**
   * Independently establishes the whole clipboard read route, the decision {@link #readClipboard}
   * trusts: the selected input method is still this IME (the host's read and the broadcast
   * delivery can straddle a switch), the device is unlocked, and the READ_CLIPBOARD app-op
   * answers MODE_ALLOWED — mirroring the gates the Android 16 `ClipboardService` applies before
   * it answers a read (`clipboardAccessAllowed`, `isDeviceLocked`), read through the paths the
   * service itself uses (`Settings.Secure` DEFAULT_INPUT_METHOD, `KeyguardManager.isDeviceLocked`,
   * `AppOpsManager.checkOp`). Called before the clipboard read and again after a negative pair:
   * the device can lock, or the app-op be ignored, between the two, and the stale pair then
   * reads as the false/null an empty clipboard produces.
   *
   * @return null when the route holds, otherwise the sentinel naming the failure:
   *     {@link #IME_CHANGED} for a confirmed switch, any other string for a denied or
   *     indeterminate access.
   */
  private String clipboardReadRouteDenial() {
    // The IME can change between the host's settings read and delivery of the broadcast.
    String selected =
        Settings.Secure.getString(getContentResolver(), Settings.Secure.DEFAULT_INPUT_METHOD);
    ComponentName active = selected == null ? null : ComponentName.unflattenFromString(selected);
    if (active == null) {
      return "unknown-ime";
    }
    if (!new ComponentName(this, TestInputMethodService.class).equals(active)) {
      return IME_CHANGED;
    }
    KeyguardManager keyguard = (KeyguardManager) getSystemService(Context.KEYGUARD_SERVICE);
    if (keyguard != null && keyguard.isDeviceLocked()) {
      return "device-locked";
    }
    try {
      AppOpsManager appOps = (AppOpsManager) getSystemService(Context.APP_OPS_SERVICE);
      if (appOps == null) {
        // No app-op service to consult: access cannot be established, so fail closed.
        return "no-appops-service";
      }
      // `android:read_clipboard` is the service's own op string (AppOpsManager.OPSTR_READ_CLIPBOARD,
      // a system API outside the SDK jar); checkOp throws on MODE_ERRORED, read as the denial.
      int mode = appOps.checkOp("android:read_clipboard", Process.myUid(), getPackageName());
      return mode == AppOpsManager.MODE_ALLOWED ? null : "read-clip-op-mode-" + mode;
    } catch (SecurityException denial) {
      return "read-clip-op-denied";
    } catch (Throwable error) {
      Log.w(TAG, "clipboardReadRouteDenial: check failed " + error.getClass().getSimpleName());
      return "appops-threw";
    }
  }

  /** Reports one route failure: a confirmed switch answers code 7, any denial code 6. */
  private void reportClipboardRouteDenial(BroadcastReceiver.PendingResult pending, String denial) {
    if (IME_CHANGED.equals(denial)) {
      pending.setResult(RESULT_CLIPBOARD_IME_CHANGED, "ime-changed", null);
      return;
    }
    clipboardDenied(pending, denial);
  }

  /** One indeterminate clipboard access, with the helper detail that names how it stayed open. */
  private static void clipboardDenied(BroadcastReceiver.PendingResult pending, String detail) {
    pending.setResult(RESULT_CLIPBOARD_INDETERMINATE, "clipboard-denied:" + detail, null);
  }

  private boolean clearText(InputConnection ic) {
    ic.beginBatchEdit();
    try {
      ic.performContextMenuAction(android.R.id.selectAll);
      return ic.commitText("", 1);
    } finally {
      ic.endBatchEdit();
    }
  }

  @Override
  public boolean onEvaluateInputViewShown() {
    return false;
  }

  @Override
  public boolean onEvaluateFullscreenMode() {
    return false;
  }

  @Override
  public View onCreateInputView() {
    return null;
  }
}
