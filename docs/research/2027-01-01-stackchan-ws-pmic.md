# StackChan: opt-in transport and boot-status patches

- verified_at: 2027-01-01
- recheck_trigger: firmware dependency or physical-event, reconnect, or device-health patch changes
- related_assets: `firmware-ws-hardening.mjs`, `firmware-pmic-reset-cause.mjs`, `firmware-ws-hardening.test.mjs`

## Upstream contracts and gaps

- [esp-ml307 TCP, 39638f2](https://github.com/78/esp-ml307/blob/39638f2/src/esp/esp_tcp.cc) returns a failed send without retiring the stream. [WebSocket](https://github.com/78/esp-ml307/blob/39638f2/src/web_socket.cc) treats even zero as success and sends Pong inline unless `OnPing` is installed.
- [xiaozhi-esp32 v2.5.2](https://github.com/78/xiaozhi-esp32/blob/v2.5.2/main/protocols/websocket_protocol.cc) resets the socket used by audio and text. Optional physical events add another sender.
- [StackChan 5832c481](https://github.com/m5stack/StackChan/blob/5832c481/firmware/main/hal/board/stackchan.cc) initializes the PMIC before starting periodic power polling. ESP `poweron` alone does not identify the PMIC event.

## Adopted

Run against a **disposable firmware directory**, not a publication workflow:

1. After physical-event and reconnect edits, run `node adapters/stackchan-gateway/scripts/firmware-ws-hardening.mjs <firmware-dir> --require-managed-component`. Without the flag, a missing managed component defers TCP patching; rerun strictly after dependency resolution.
2. After device health, run `node adapters/stackchan-gateway/scripts/firmware-pmic-reset-cause.mjs <firmware-dir>`. Both battery objects carry optional numeric `pmic_pwron_status` (0x20) and `pmic_pwroff_status` (0x21). Invalid reads are omitted independently; zero is valid.
3. `npm run test:stackchan` checks source drift, composition, reapplication, failed writes, deferred Pong payload ownership and boot sampling. The socket lock only protects ownership; neither send nor transport destruction runs under it.

## Rejected / deferred

Do not close a descriptor from the sender, retain a socket through its own Ping callback, poll boot registers, write PMIC controls or infer a specific supply fault from raw bytes. Gateway decoding and rolling OTA integration are separate; no firmware workflow changes or device rollout here.
