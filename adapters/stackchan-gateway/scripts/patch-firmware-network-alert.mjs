#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const NETWORK_ALERT_MARKER = 'STACKCHAN_NETWORK_ALERT_PATCHED';

function replaceOnce(text, pattern, replacement, label) {
  if (typeof pattern === 'string') {
    if (!text.includes(pattern)) {
      throw new Error(`Could not locate ${label}.`);
    }
    return text.replace(pattern, () => replacement);
  }
  if (!pattern.test(text)) {
    throw new Error(`Could not locate ${label}.`);
  }
  return text.replace(pattern, replacement);
}

/**
 * Patches `main/hal/board/stackchan_display.cc` so `SetStatus(Lang::Strings::ERROR)`
 * lights the onboard RGB LED amber-red (168, 36, 0) instead of leaving LED off.
 * `STANDBY` / `DismissAlert()` restores LED back to (0, 0, 0).
 */
export function patchNetworkAlertDisplaySource(source) {
  const text = String(source || '');
  if (!text.includes('StackChanAvatarDisplay::SetStatus(')) {
    throw new Error('Unexpected stackchan_display.cc: missing StackChanAvatarDisplay::SetStatus().');
  }
  if (text.includes(NETWORK_ALERT_MARKER)) {
    return { changed: false, source: text };
  }
  const patched = replaceOnce(
    text,
    /([ \t]*GetHAL\(\)\.setRgbColor\(0,\s*0,\s*0,\s*50\);\r?\n[ \t]*GetHAL\(\)\.refreshRgb\(\);\r?\n[ \t]*\}\s*else\s*\{\r?\n[ \t]*avatar\.setSpeech\(status\);\r?\n[ \t]*\})/,
    (match) => {
      const m = match.match(/^([ \t]*)GetHAL\(\)\.setRgbColor/);
      const indent = m ? m[1] : '        ';
      const braceIndent = indent.length >= 4 ? indent.slice(0, indent.length - 4) : '';
      return `${indent}GetHAL().setRgbColor(0, 0, 0, 50);\n`
        + `${indent}GetHAL().refreshRgb();\n`
        + `${braceIndent}} else if (strcmp(status, Lang::Strings::ERROR) == 0) {\n`
        + `${indent}/* ${NETWORK_ALERT_MARKER} */\n`
        + `${indent}GetHAL().setRgbColor(0, 168, 36, 0);\n`
        + `${indent}GetHAL().refreshRgb();\n`
        + `${indent}avatar.setSpeech(status);\n`
        + `${braceIndent}} else {\n`
        + `${indent}avatar.setSpeech(status);\n`
        + `${braceIndent}}`;
    },
    'SetStatus() SPEAKING / else branch in stackchan_display.cc',
  );
  return { changed: true, source: patched };
}

/**
 * Patches `xiaozhi-esp32/main/application.cc` so Wi-Fi disconnection after boot
 * triggers a visible + audible local alert (amber-red LED via ERROR status, sad
 * emotion, "网络已断开，正在重连…" speech bubble, and OGG_EXCLAMATION with 30s
 * cooldown) and Wi-Fi recovery dismisses the alert + plays OGG_SUCCESS.
 */
export function patchNetworkAlertApplicationSource(source) {
  const text = String(source || '');
  if (!text.includes('Application::HandleNetworkDisconnectedEvent()')
    || !text.includes('Application::HandleNetworkConnectedEvent()')) {
    throw new Error('Unexpected application.cc: missing network event handlers.');
  }
  if (text.includes(NETWORK_ALERT_MARKER)) {
    return { changed: false, source: text };
  }

  let patched = text;

  patched = replaceOnce(
    patched,
    'void Application::HandleNetworkConnectedEvent() {',
    `/* ${NETWORK_ALERT_MARKER} */\n`
      + 'static bool s_stackchan_net_disconnected_alert = false;\n'
      + 'static int64_t s_stackchan_last_net_alert_sound_us = 0;\n\n'
      + 'void Application::HandleNetworkConnectedEvent() {',
    'HandleNetworkConnectedEvent() signature in application.cc',
  );

  patched = replaceOnce(
    patched,
    /(void Application::HandleNetworkConnectedEvent\(\)\s*\{[\s\S]*?display->UpdateStatusBar\(true\);\r?\n)(\})/,
    (_match, prefix, closing) =>
      `${prefix}    if (s_stackchan_net_disconnected_alert) {\n`
      + '        s_stackchan_net_disconnected_alert = false;\n'
      + '        DismissAlert();\n'
      + '        audio_service_.PlaySound(Lang::Sounds::OGG_SUCCESS);\n'
      + `    }\n${closing}`,
    'HandleNetworkConnectedEvent() epilogue in application.cc',
  );

  patched = replaceOnce(
    patched,
    /(void Application::HandleNetworkDisconnectedEvent\(\)\s*\{[\s\S]*?display->UpdateStatusBar\(true\);\r?\n)(\})/,
    (_match, prefix, closing) =>
      `${prefix}    if (state != kDeviceStateStarting && state != kDeviceStateWifiConfiguring &&\n`
      + '        state != kDeviceStateActivating) {\n'
      + '        s_stackchan_net_disconnected_alert = true;\n'
      + '        const int64_t now_us = esp_timer_get_time();\n'
      + '        const bool play_sound = (s_stackchan_last_net_alert_sound_us == 0) ||\n'
      + '                                (now_us - s_stackchan_last_net_alert_sound_us >= 30LL * 1000 * 1000);\n'
      + '        if (play_sound) {\n'
      + '            s_stackchan_last_net_alert_sound_us = now_us;\n'
      + '        }\n'
      + '        last_error_message_ = "\\xe7\\xbd\\x91\\xe7\\xbb\\x9c\\xe5\\xb7\\xb2\\xe6\\x96\\xad\\xe5\\xbc\\x80\\xef\\xbc\\x8c\\xe6\\xad\\xa3\\xe5\\x9c\\xa8\\xe9\\x87\\x8d\\xe8\\xbf\\x9e\\xe2\\x80\\xa6";\n'
      + '        Alert(Lang::Strings::ERROR, last_error_message_.c_str(),\n'
      + '              "sad", play_sound ? Lang::Sounds::OGG_EXCLAMATION : std::string_view{});\n'
      + `    }\n${closing}`,
    'HandleNetworkDisconnectedEvent() epilogue in application.cc',
  );

  return { changed: true, source: patched };
}

export function patchNetworkAlertFiles(firmwareDir) {
  const root = path.resolve(firmwareDir);
  const targets = [
    {
      file: path.join(root, 'main', 'hal', 'board', 'stackchan_display.cc'),
      fn: patchNetworkAlertDisplaySource,
    },
    {
      file: path.join(root, 'xiaozhi-esp32', 'main', 'application.cc'),
      fn: patchNetworkAlertApplicationSource,
    },
  ];
  const results = [];
  for (const { file, fn } of targets) {
    if (!fs.existsSync(file)) {
      throw new Error(`Required firmware file not found: ${file}`);
    }
    const raw = fs.readFileSync(file, 'utf8');
    const res = fn(raw);
    if (res.changed) {
      fs.writeFileSync(file, res.source, 'utf8');
    }
    results.push({ target: file, changed: res.changed });
  }
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2] || '.';
  for (const r of patchNetworkAlertFiles(dir)) {
    console.log(`[patch-firmware-network-alert] ${r.changed ? 'patched' : 'already patched'}: ${r.target}`);
  }
}
