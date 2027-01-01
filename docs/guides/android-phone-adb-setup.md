# Android phone: local wireless ADB setup

The StackChan gateway connects its local controller to four owner-only Hub tools.
Use only a phone you own or are authorized to control, on a trusted private LAN.
ADB pairing gives the workstation **more access than this module permits**. Protect the
workstation and do not forward debugging ports, share pairing codes or publish device output.

## Pair once (Android 11+)

1. Install current [Android SDK Platform Tools](https://developer.android.com/tools/releases/platform-tools).
   Put `adb` on `PATH`. Connect the phone and workstation to the same trusted Wi-Fi.
2. On the phone, enable Developer options (tap **Build number** seven times), then
   **Developer options > Wireless debugging > Pair device with pairing code**.
3. In a local terminal, replace the placeholders with the pairing dialog's private
   IPv4 address and **pairing port**. Enter the code only at the interactive prompt.

   ```text
   adb pair <private-ip>:<pairing-port>
   ```

4. Return to the main **Wireless debugging** screen. Use its **connection port**,
   not the pairing port. Check that the exact endpoint appears with state `device`:

   ```text
   adb connect <private-ip>:<connection-port>
   adb devices
   ```

The controller never pairs, connects, unlocks or chooses the first device automatically.
Use an explicit RFC 1918 IPv4 endpoint with port 1–65535, not a hostname, mDNS alias,
loopback, public address or bare IP. A directly authorized USB serial is also supported;
leading flags and ambiguous network-style serials are rejected.

## Configure and check locally

In PowerShell at the repository root, replace the placeholders locally. Use exact,
comma-separated package IDs, not display names, wildcards or package prefixes.

```powershell
$env:STACKCHAN_ANDROID_SERIAL = '<private-ip>:<connection-port>'
$env:STACKCHAN_ANDROID_ALLOWED_APPS = 'org.example.notes,org.example.reader'
# Optional: pin the trusted adb executable from PATH for this process.
$env:STACKCHAN_ANDROID_ADB_BIN = (Get-Command adb.exe -CommandType Application).Source
node --input-type=module -e "import {createAndroidPhoneAdb} from './adapters/stackchan-gateway/src/androidPhoneAdb.mjs'; console.log(await createAndroidPhoneAdb().getStatus())"
```

`getStatus()` reports `adbAvailable`, authorized `devices` as `{ transport, selected }`,
`allowedAppCount` (excluding denied packages), and `ready`. Readiness means the configured
transport and app scope are usable, **not** that the screen is unlocked or a write is safe.
`PHONE_ERRORS` exports the stable failure codes. Construct a new controller after changing configuration.

## Using the Hub tools

Set the three variables above in the gateway environment. The binary defaults to `adb`;
without an app allowlist **all writes are disabled**. Pairing and unlocking remain manual.
In an owner desktop chat or authorized writable Chief turn on Copilot or DSH:

1. `phone_status` checks readiness. Diagnostics retain only the last availability and
   device/app counts. Prefer the configured target; never paste device identifiers in chat.
2. `phone_snapshot` returns a compact `@eN` tree (`maxElements` 10–120). Use
   `phone_action` with a fresh reference and check the returned `diff` before another read.
   The Hub accepts directional swipes only and limits `type_text` to 200 safe ASCII characters.
3. Only if the screen remains unclear, use `phone_screenshot`. It uses the private
   session attachment channel (PNG up to 2 MiB), with no separate cloud vision fallback.
   A screenshot can contain personal information. Never publish it or enter secrets.

Readonly and StackChan voice turns do not receive these tools. Voice requests must use
`handoff_to_chief(scope="action")` and wait for a human decision. A guard failure is
not an invitation to use coordinates, another app or another method. Stop and ask the owner.

## Local action contract

- `snapshot()` reads the unlocked foreground hierarchy, returns `tree`, `truncated` and
  `diff`, and caches references for this device. The first 120 relevant controls are
  shown; hit testing also checks omitted controls. `+`, `-`, `~` mean added, gone and changed.
- `executeAction({ action: 'tap', ref: '@e1' })` targets the last observed element after
  a fresh check. Alternatively supply integer `x, y`. `swipe` takes `direction`
  (`up`, `down`, `left`, `right`) or `x1, y1, x2, y2`. Both return the refreshed diff.
  If `sent: true` accompanies an error, the gesture was dispatched but observation
  failed. Inspect the phone before retrying. A timeout also leaves the outcome uncertain.
- `launch_app` takes `packageName`. `press_key` accepts `home`, `back`, `recents`, `enter`,
  `volume_up`, `volume_down` or `media_play_pause`. Enter requires a safe focused button.
- `type_text` takes `text` and optionally a matching `ref`. Focus the editor first.
  Use 1–256 ASCII letters, digits, spaces or `._@-`, with no leading hyphen. Never
  supply secrets: errors omit input, but local processes may see command arguments.
- `captureScreenshot()` returns an in-memory PNG `buffer` on demand only, at most 8 MiB.
  All operations except status accept an explicit local `serial`. Treat snapshots, diffs
  and images as private; do not log, redistribute or attach them to issues.

## Hard stops and recovery

| Result | Local action |
| --- | --- |
| `PHONE_ADB_UNAVAILABLE` / `PHONE_DEVICE_OFFLINE` | Check `adb version`, the trusted binary path and `adb devices`. Reconnect using the current port after a Wi-Fi change. Re-pair only if trust was revoked. |
| `PHONE_APP_ALLOWLIST_REQUIRED` / `PHONE_APP_NOT_ALLOWED` | No writes without explicit scope. Launch checks the destination; other writes check the foreground package. Scope limits writes, not reads of ordinary apps. |
| `PHONE_SENSITIVE_APP_BLOCKED` | Finance, wallets, authenticators, password managers, installers, permission controllers, Settings and messaging packages remain blocked even if listed. No hierarchy or screenshot is returned. |
| `PHONE_PASSWORD_FIELD_BLOCKED` / `PHONE_HIGH_RISK_BLOCKED` | Passwords, verification codes, payments, orders, sending, posting, deletion, installation and grants are manual only. For example a button labeled `Send` or a parent with ID `confirm_payment` is blocked. English and Chinese policy checks cannot be disabled. `requiresHumanApproval` is not a retry override. |
| `PHONE_LOCKED` / `PHONE_LOCK_STATE_UNKNOWN` | Wake and unlock locally. Unsupported vendor lock diagnostics fail closed. |
| `PHONE_UI_UNAVAILABLE` / `PHONE_FOREGROUND_UNKNOWN` / `PHONE_SCREEN_CHANGED` / `PHONE_STALE_REF` | Wait for a stable, single foreground window and request a new snapshot. A missing hierarchy or unsupported vendor dump is not permission for a blind tap. |
| `PHONE_UNSUPPORTED_TEXT` | Use the local IME for Chinese or other unsupported input. This controller does not install or broadcast to ADB Keyboard. |
| `PHONE_SECURE_SCREEN_BLOCKED` | A zero or black frame may indicate `FLAG_SECURE`. Use the phone directly. The heuristic cannot detect every protected region. |

UI labels and Android diagnostics are imperfect. A screen can change between the final
check and input; do not automate sensitive workflows. When finished, run
`adb disconnect <private-ip>:<connection-port>`, turn off Wireless debugging and choose
**Forget** under **Paired devices** to revoke workstation access.

References: [Android wireless debugging and screencap](https://developer.android.com/tools/adb),
[ADB manual](https://android.googlesource.com/platform/packages/modules/adb/+/refs/heads/main/docs/user/adb.1.md),
[AOSP UI hierarchy](https://android.googlesource.com/platform/frameworks/testing/+/refs/heads/main/uiautomator/library/core-src/com/android/uiautomator/core/AccessibilityNodeInfoDumper.java).
