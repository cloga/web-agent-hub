# WAVE ROVER control and delivery

verified_at: 2027-01-02

recheck_trigger: chassis firmware, vision calibration, PubSub negotiation or command receipt schema changes

related_assets: `adapters/rover-device/test/local-control.test.mjs`, `adapters/stackchan-gateway/test/rover-lan.test.mjs`, `api/test/device-command-trace.test.js`, `web/rover-workspace.test.mjs`, `npm run test:web`

## Evidence and gap

- [Waveshare firmware, 2025-11-28](https://github.com/waveshareteam/ugv_base_general/tree/d308df91b333a513f45a238bef9ba9a0a5edf64c/General_Driver): `movtion_module.h` applies half the track width to ROS angular input; 0.7 with a 0.125 track yields only ~22 PWM before correction. `web_page.h` uses direct T:1 wheels, `uart_ctrl.h` and `ugv_led_ctrl.h` route T:132 to independent PWM outputs. Firmware is not evidence of installed lamps or measured motion.
- [Azure JSON subprotocol](https://learn.microsoft.com/en-us/azure/azure-web-pubsub/reference-json-webpubsub-subprotocol) and [Node native WebSocket](https://nodejs.org/en/learn/getting-started/websocket): direct server messages can wake a Node 22 host without joining groups, adding dependencies or waiting for the old 3 s poll.

## Adopted

1. Offline wheel fixtures cover opposite signs, proportional saturation at ±0.5, both steering orientations and the existing pre-armed watchdog. Keep T:13 explicitly for the separately calibrated local vision controller.
2. Only a server hint for the configured device triggers a pull. Poll through negotiation failures, reuse telemetry younger than 1 s, force diagnostics and flush receipts immediately.
3. Keep the last 24 command traces per device for 30 min from enqueue, with pseudonymous requesters, numeric payload summaries and allowlisted outcome fields. Expire queued motion after 10 s or on stop. Do not extend retention of connector content.
4. A successful GET envelope is not an execution acknowledgement. Check `status`, `commandId`, `result.ok` (also `trace.ok`) before changing the light control. Display the most recent five records.
5. Send newly committed, allowlisted rover results to the negotiated `member:` user only. Match server frames on device, command and action, race durable polling, and time dispatch to receipt. The [WebSocket constructor](https://developer.mozilla.org/en-US/docs/Web/API/WebSocket/WebSocket) targets the private console's own origin, never a LAN socket from the hosted PWA. Keep 1 KiB messages, a single lease and independent gateway and adapter stop timers.

## Rejected

No cloud socket command execution, mixed-content exceptions, new relay or retries of unconfirmed motion. The durable queue remains authoritative for cloud control; LAN commands stay local. Neither HTTP 202 from the Hub nor HTTP 200 from the chassis proves physical light output.
