# Android push-to-talk voice client

`clients/android-voice` is a foreground-only Kotlin client for Android 8.0 or later.
It connects to `/mobile/ws` on `adapters/stackchan-gateway`. The device WebSocket
and the Hub web app are not substitutes. Installing the app does not install the gateway.

## Build and install

Use JDK 17, Android SDK Platform 35, Build Tools 34.0.0 and Platform Tools.
Set `JAVA_HOME` and `ANDROID_HOME` in the build shell. The wrapper pins Gradle 8.9
and verifies the distribution checksum. From `clients/android-voice` run:

```sh
./gradlew testDebugUnitTest assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

On Windows use `.\gradlew.bat testDebugUnitTest assembleDebug` and
`adb install -r app\build\outputs\apk\debug\app-debug.apk`. The debug key is local:
updating an existing installation requires the same signer. Do not publish debug
packages, keys, `local.properties` or SDK directories. The JVM tests cover OkHttp
loopback bursts, slow playback, cancellation and route changes, not physical hardware.
After copying the APK outside the checkout, run `./gradlew clean` before the
repository export scan: generated Android reports can contain local build paths.

On Xiaomi MIUI/HyperOS, enable Developer options by tapping the OS version repeatedly
in **About phone**. Under **Additional settings → Developer options**, enable USB
debugging and, if required, **Install via USB**. Connect a trusted workstation,
approve its prompt, check `adb devices`, then run the install command and confirm
on the unlocked phone. Follow any device or organization restrictions. Turn off
USB debugging after testing.

## Connect and talk

1. Provision a dedicated random `STACKCHAN_MOBILE_TOKEN` through the gateway's
   private environment and apply it at the next safe gateway restart.
   Never put the value in commands, logs, links, screenshots or repository files.
2. Open **Settings**. Enter a base URL without `/mobile/ws`, credentials, query or
   fragment. Enter the matching token without the `Bearer` prefix. Changing the
   gateway requires entering the token again. **Test connection** waits for the
   gateway `hello`, not just a successful HTTP upgrade. **Save** connects the app.
3. Allow the microphone while using the app. With **Bluetooth mic** enabled, allow
   Nearby devices on Android 12+. Press again after permission prompts. Hold until
   the microphone badge appears, speak, then release. In tap mode, tap once to
   begin and again to send. Presses shorter than 250 ms and releases before audio
   arrives send no turn. **Stop** cancels capture, waiting or playback.
4. If disconnected, check the path, network and token, then tap **Connect**. A
   failed turn is not automatically replayed.

Prefer `wss://voice.example.org` with a valid system-trusted certificate. For
remote access, use a private Tailscale route with HTTPS termination or a protected
Cloudflare Tunnel forwarding the WebSocket upgrade and `Authorization` header.
Do not expose an unauthenticated listener. Redirects and TLS downgrades are disabled.

For isolated LAN tests only, `ws://<private-IPv4>:<port>` accepts canonical RFC 1918
literals. **Cleartext exposes both the token and speech to the network.** Use a
disposable token and rotate it after testing. Android's network security XML cannot
express arbitrary subnets, so it permits cleartext at the platform layer; the
client checks the literal address before creating a request, bypasses proxies and
rejects public addresses and DNS names for `ws://`. Use `wss://` elsewhere.

## Gateway contract (protocol 1)

The gateway accepts `Authorization: Bearer` or `X-Mobile-Token`, never a URL
token. A dedicated mobile token takes precedence. If blank, the **owner control
token** (`STACKCHAN_CONTROL_TOKEN`) is the only fallback; prefer a dedicated token
instead of distributing control credentials. Without either, upgrades return
401 even on loopback. Use one header only. Up to eight phones can connect.

`hello` identifies a connection, not a hardware device or a selectable Hub
session. Only manual push-to-talk is supported. Each recording is limited to
60 seconds and 1,920,000 bytes. The gateway keeps input in memory, bypasses
audio capture and diagnostic sampling, and clears the recording on recognition,
abort, timeout or disconnect. Speech services receive audio for recognition;
the bound Hub session receives the transcript as a read-only turn. This is not
a promise about downstream service retention. Writes still require the existing
approval handoff. Phones never become robot camera, playback or display targets.

In automatic mode, a failed Volcengine stream can fall back once to Azure
REST when available, even if retrying Volcengine would be pointless. Silence,
cancellation and attempts already recovered by the streaming recognizer do not
trigger a second transcription.

Use each `tts_start` for the actual format, sample rate and channel count:
PCM16LE streams when available; `tts_format: "mp3"` or unavailable streaming
selects 24 kHz mono MP3 instead. For MP3 the gateway lets the Hub select the
provider's default encoding, independently of ASR routing.
`tts_end` closes one sentence. `turn_done` closes the turn;
`error` ends failed processing. A rolling drain rejects new recordings but
allows active ones to finish within the existing gateway deadline.

Contract references (verified 2027-01-01; revisit when changing authentication,
audio framing or playback): [Bearer headers](https://www.rfc-editor.org/rfc/rfc6750#section-2.1),
[WebSocket authentication and TLS](https://www.rfc-editor.org/rfc/rfc6455#section-10.5)
and [Android PCM format](https://developer.android.com/reference/android/media/AudioFormat#ENCODING_PCM_16BIT).
The gateway's `test/mobile-voice.test.mjs` exercises the header, isolation,
PCM, fallback and cancellation boundaries without a live provider.

## Audio, routing and privacy

The client sends a header-only Bearer credential, then `hello` with `android-ptt`,
PCM16 and a PCM16 reply preference. Manual `listen` start/stop frames bracket raw
16 kHz mono PCM16LE (1,920 bytes per 60 ms). Recognition and reply text update the
current screen. PCM speech streams to `AudioTrack`; MP3 fallback buffers at most
4 MiB per sentence in memory for `MediaPlayer`. Individual binary messages may be
up to 4 MiB. The playback queue holds at most 4 MiB of audio payload. When full,
the ordered receiver pauses the socket reader rather than dropping frames or
blocking the UI. `turn_done` stops the network inactivity timer without cutting
off queued speech. `abort` interrupts playback and releases pending writes.

* The app writes **no recording or playback files**. It keeps audio and transcripts
  in RAM. Pausing cancels the turn; leaving the screen closes the connection. There
  is no background service, wake word, boot receiver or accessibility integration.
  Gateway and downstream service retention are separate policies.
* The token, base URL and preferences are encrypted together using Android Keystore
  AES-256-GCM. The key stays on the device. Clear app data to remove settings.
* Pair a headset in system settings and enable both call and media audio. A2DP is
  output-only. Android 12+ uses `setCommunicationDevice` for SCO/BLE. Android 8–11
  requests `startBluetoothSco`. The app declares only Internet, microphone and
  Bluetooth Connect. Android can ignore legacy SCO activation without
  `MODIFY_AUDIO_SETTINGS`; this client cannot force that profile or change global
  audio mode. If selection fails or is unconfirmed after about 1.2 seconds, the
  client switches to phone input. Each recorder has its own routing window: it
  discards frames from unconfirmed inputs for up to 450 ms. If SCO still lingers,
  the client reopens the phone recorder once, then reports a microphone error
  rather than transmitting headset audio. Wired headsets can also supply input.
* By default the recorder closes and the communication request clears before
  playback, leaving normal media routing (A2DP, wired or speaker) to Android.
  If the start of replies is clipped, try **Keep call audio (HFP)**. It retains
  a confirmed headset route through playback at call quality. Disable Bluetooth
  mic for phone capture with media playback.

## Device acceptance and v2

Before rollout, test a real gateway and phone: verify the hello within 10 seconds,
partial/final recognition, reply text, PCM and MP3 audio, short taps, interruption,
and recovery after disconnect. Repeat with Bluetooth disabled, permitted, denied
and disconnected mid-turn. Check the mic badge, the fallback deadline, restoration
of media output and that pressing Home stops recording. No real-device result
should be inferred from a debug build.

V2 candidates: a headset compatibility matrix, explicit input selection and
opt-in, content-free route timing diagnostics.

Routing references (verified 2027-01-01; revisit when changing SDK or permissions):
[communication devices](https://developer.android.com/develop/connectivity/bluetooth/ble-audio/audio-manager),
[legacy SCO permission check](https://android.googlesource.com/platform/frameworks/base/+/android-11.0.0_r1/services/core/java/com/android/server/audio/AudioService.java)
and [network security configuration](https://developer.android.com/privacy-and-security/security-config).
