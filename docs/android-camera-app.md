# Hub Camera · 安卓局域网相机 / Android LAN camera

手机仅提供 H.264 视频，不录音、不写录像、不连云端。手机推流、Ubuntu 上的 Hub 相机服务、投屏是三个独立开关。先征得入镜者同意；停止投屏不会关闭手机相机。

The phone is a standalone H.264 RTSP source, not a Hub client. No audio, recording or cloud connection. Obtain consent first. Phone streaming, the Ubuntu adapter's preview stream and casting have separate stop controls. An explicit Hub photo request **does** upload a JPEG to the selected session.

## 1. 构建与安装 / Build and install

配置 JDK 17、Android SDK Platform 35、Build Tools 34.0.0 和 Platform Tools，设置 `JAVA_HOME` 和 `ANDROID_HOME`。进入 `clients/android-camera`。首次构建需要下载工具和依赖，缓存齐全后可用 `--offline`。

Set the two environment variables above, then run from `clients/android-camera`. The Gradle 8.9 wrapper verifies its distribution checksum. Android 8.0+ (API 26), a camera and a hardware AVC encoder are required. On Windows, use `.\gradlew.bat` and the corresponding `.bat` / `.exe` tools.

```sh
./gradlew testDebugUnitTest lintDebug assembleDebug
apk=app/build/outputs/apk/debug/app-debug.apk
"$ANDROID_HOME/build-tools/34.0.0/apksigner" verify --verbose "$apk"
"$ANDROID_HOME/build-tools/34.0.0/aapt" dump permissions "$apk"
adb devices
adb install -r "$apk"
```

仅在可信电脑上启用 USB 调试并在手机确认，完成后关闭调试。也可将 APK 复制到手机，系统允许时手动安装，再撤销安装来源权限。升级须同一签名，不提交 APK、密钥或 `local.properties`。

Approve USB debugging on the unlocked device only for a trusted workstation, or transfer the APK and authorize its installer temporarily. Keep the same signing key for updates. Never publish debug builds or keys. The exact permission list is `INTERNET`, `ACCESS_NETWORK_STATE`, `CAMERA`, `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_CAMERA`, `POST_NOTIFICATIONS`, `WAKE_LOCK`.

安装或另存 APK 后，先运行 `./gradlew clean`，再从仓库根目录执行 `npm run verify:fast`。After installing or saving the APK, clean the Android build before repository verification: generated lint reports contain local paths that the export scan rejects.

## 2. 手机开播 / Start on the phone

1. 手机与接收端接入同一可信私网。点 **开始推流**，允许相机和通知。默认后置、720p / 15 fps / 1500 kbps，点 **切到前置** 可换镜。推荐横屏；竖屏画面保留比例。关屏或切到后台时前台服务继续编码，通知可 **停止推流**。
2. 点 **复制地址** 获取完整 URL（剪贴板含密码）；**显示密码** 只在本机查看。**复制 Hub 安装命令** 使用占位符，不含密码。停播后可改端口、分辨率、帧率、码率、认证或生成新密码。改密码后更新 Ubuntu 配置。
3. 断流时检查 Wi-Fi 客户端隔离、VPN、省电限制和相机占用。允许通知、后台运行；必要时在系统设置中为本应用关闭电池优化。长时间使用注意供电、散热。换网后确认新地址并手动开播。

Tap **开始推流** (Start) while the app is visible. Allow camera and notifications for the persistent stop action. The app starts off, uses the rear lens by default, and keeps encoding when the preview detaches. Use landscape for the full frame. Allow background operation if your vendor's battery manager stops the service. Check power, heat, Wi-Fi isolation and the current address. A lost/changed LAN address ends the stream; restart manually.

Only an active Wi-Fi/Ethernet RFC1918 IPv4 address is used; loopback is for JVM tests. No wildcard, cellular or VPN listener. Default: `rtsp://cam:<SECRET>@<PHONE_IP>:8554/hub-camera/live`. **复制地址** copies the full URL, including the password. **设置** (Settings) is available when stopped. Rotate the generated 16-character password there and update consumers. Keystore protects settings at rest, **not traffic**: Basic auth and video are cleartext. Never forward ports. Disable auth only on an isolated network. Do not share clipboard contents, process listings or FFmpeg diagnostics.

## 3. Ubuntu 注册第二台相机 / Add a second camera

在仓库根目录执行。需 Node.js ≥22.1、FFmpeg 和已配置的 Hub 主机。用隐藏输入粘贴完整 URL，不要把密码写入 shell 历史。现有 USB 实例保持不变。两个实例须使用不同的设备 ID、流端口和流令牌。

Run in Bash from the repository root on a trusted host. The [installer](../adapters/camera-device/README.md) discovers the existing Hub URL and host token. If absent, provision `HUB_URL` and `HUB_HOST_TOKEN` privately in the generated mode-600 environment file and rerun with the same slug. The hidden prompt avoids shell history, not local process arguments.

```bash
read -rsp 'Phone RTSP URL: ' phone_url; echo
bash adapters/camera-device/scripts/install-ubuntu-systemd.sh \
  --instance phone --stream-port 18793 --device-id camera-phone \
  --display-name 'Hub Camera' --source "${phone_url:?Missing URL}"
unset phone_url
systemctl --user is-active camera-device-phone.service
```

`~/.web-agent-hub/camera-device-phone.env` 与 `camera-device-phone.service` 独立于 `camera-device.env` 和 `camera-device.service`。默认手机 RTSP 为 8554，Ubuntu 本地 MJPEG 选择 18793（原实例 18792）。更改配置后空闲时执行 `systemctl --user restart camera-device-phone.service`。

Use a slug of 1–32 lowercase letters, digits, `_` or `-`, starting with a letter or digit. Reinstalling the same instance preserves its device ID, token and stream port unless overridden. Choose a free port (1–65535) for MJPEG, **not** the phone's RTSP port. Restart only the named unit when idle after changes. To retire it: `systemctl --user disable --now camera-device-phone.service`; protect or remove its private env file.

## 4. 绑定会话与投屏 / Bind a session and cast

1. 在 Hub 目标会话的设备面板确认 `camera-phone` 在线，选择 **绑定当前会话**；StackChan 也绑定到同一会话。检查实际回执，再按需拍照。可用安装器 `--session-id` 设相机初始会话；网关可用 `robot.bind_session`。
2. 在 `~/.web-agent-hub/stackchan-gateway.env` 的现有数组中**追加**映射，保留其他相机。把手机实例的 `CAMERA_STREAM_TOKEN` 值单独设为 `PHONE_STREAM_TOKEN`，不要用 RTSP 密码或 Hub 主机令牌。保持文件权限 600，空闲时重启网关。
3. 由所有者开启相机流，确认后选择 Stage 或明确获准的电视。只用对应目标；结束时先清屏，再停止适配器流和手机推流。

Bind both devices to the intended Hub session in Devices, then verify the command receipt. The camera installer accepts `--session-id`; the gateway also supports `robot.bind_session` with `{"sessionId":"<SESSION_ID>"}`. Confirm a requested photo reaches only that session. The gateway's default installer discovers the unsuffixed camera only. For a co-located gateway, merge this row into its existing `STACKCHAN_CAMERA_SOURCES_JSON` array, with the **named adapter's** dedicated token in a separate variable:

```ini
STACKCHAN_CAMERA_SOURCES_JSON=[{"deviceId":"camera-phone","kind":"camera","host":"127.0.0.1","streamPort":18793,"tokenEnv":"PHONE_STREAM_TOKEN"}]
PHONE_STREAM_TOKEN=<DEDICATED_STREAM_TOKEN>
```

Restart `stackchan-gateway.service` with `systemctl --user restart stackchan-gateway.service` when idle. Keep loopback for same-host use. For separate hosts, bind `CAMERA_STREAM_HOST` to the adapter's private IPv4 and use that same address in the mapping, allowing only the gateway. Never put the phone URL or a secret in the JSON.

From an authorized owner session use `device_command` to start **adapter** streaming (off by default). Confirm a matching successful receipt and fresh frames. The [gateway](../adapters/stackchan-gateway/README.md) never turns on the phone or bypasses privacy mode.

```json
{"deviceId":"camera-phone","action":"stream_control","payload":{"action":"start"}}
```

Use **one** `screen_push` example below. `deviceId` selects the gateway; `cameraDeviceId` selects the source. Stage needs a connected viewer; TV needs explicit permission, LAN reachability, a configured DLNA renderer and FFmpeg with libx264. Verify playback on the actual screen, not just the receipt.

```json
{"deviceId":"<GATEWAY_ID>","target":"stage","kind":"camera","cameraDeviceId":"camera-phone"}
```

```json
{"deviceId":"<GATEWAY_ID>","target":"tv","kind":"camera","cameraDeviceId":"camera-phone"}
```

Clear the same target with `kind:"clear"`, send `stream_control` with `{"action":"stop"}`, then tap **停止推流** on the phone. For `CAMERA_STREAM_UNAVAILABLE`, check the local token, port, running stream, binding and privacy state; do not retry on another screen.

## 5. 验收 / Verification

可设置 `CAMERA_TEST_FFMPEG` 为本机带 libx264 的 FFmpeg 可执行文件路径，再运行 `./gradlew testDebugUnitTest --rerun-tasks`。该可选测试用合成画面做 TCP/UDP 回环，不代表真实手机性能。

The opt-in FFmpeg test uses generated H.264 and checks TCP first-JPEG latency under 500 ms with the adapter's phone-only probe settings; unrestricted FFmpeg probing may take seconds. For a hardware check, use the hidden URL prompt above and run the following **before** `unset phone_url` on a trusted host. Do not paste diagnostics into a ticket.

```bash
time ffmpeg -v error -rtsp_transport tcp -probesize 32 -analyzeduration 1 -threads 1 \
  -i "$phone_url" -frames:v 1 -f image2pipe -vcodec mjpeg -q:v 2 pipe:1 | wc -c
```

实机逐项检查：首帧非空且可解码、换镜和旋转画面正确、锁屏 60 秒后仍可取帧、回前台预览恢复、通知停止后连接关闭。重开应用不应自动推流。

Confirm a decodable frame, switch lenses and rotate, lock for 60 seconds, capture again, and verify preview recovery without reconnecting. Stop from the notification and verify the listener closes. Relaunch must remain off. A maximum of four RTSP connections is supported; a stalled viewer is disconnected.

Protocol references (verified 2027-01-02): [Android camera foreground service](https://developer.android.com/develop/background-work/services/fgs/service-types#camera), [RTSP 1.0](https://www.rfc-editor.org/rfc/rfc2326#section-10.12), [H.264 RTP](https://www.rfc-editor.org/rfc/rfc6184#section-5.8). Recheck on target SDK or transport changes.
