#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const PATCH_MARKER = 'STACKCHAN_AUTO_LAN_OTA_RETRY_PATCHED';

const FETCH_BLOCK_RE = /auto\s+http\s*=\s*SetupHttp\(\);\s*std::string\s+data\s*=\s*board\.GetSystemInfoJson\(\);\s*std::string\s+method\s*=\s*data\.length\(\)\s*>\s*0\s*\?\s*"POST"\s*:\s*"GET";\s*http->SetContent\(std::move\(data\)\);[\s\S]*?data\s*=\s*http->ReadAll\(\);\s*http->Close\(\);/;

const REPLACEMENT_FETCH_BLOCK = `/* ${PATCH_MARKER} */
    std::string sys_info = board.GetSystemInfoJson();
    std::string method = sys_info.length() > 0 ? "POST" : "GET";
    std::string data;
    bool fetched = false;
    NetworkResult<> last_err = std::unexpected(NetworkError::ProtocolError());

    {
        Settings wifi_settings("wifi", false);
        std::string lan_url = wifi_settings.GetString("lan_ota_url");
        if (lan_url.rfind("http://", 0) == 0 && lan_url != url) {
            ESP_LOGI(TAG, "Trying cached LAN OTA URL first: %s", lan_url.c_str());
            auto lan_http = SetupHttp();
            std::string body_copy = sys_info;
            lan_http->SetContent(std::move(body_copy));
            if (auto opened = lan_http->Open(method, lan_url); opened) {
                auto sc = lan_http->GetStatusCode();
                if (sc && *sc == 200) {
                    data = lan_http->ReadAll();
                    lan_http->Close();
                    fetched = !data.empty();
                } else {
                    lan_http->Close();
                }
            }
            if (!fetched) {
                ESP_LOGW(TAG, "Cached LAN OTA unreachable, falling back to primary OTA URL");
            }
        }
    }

    for (int attempt = 1; !fetched && attempt <= 3; ++attempt) {
        auto http = SetupHttp();
        std::string body_copy = sys_info;
        http->SetContent(std::move(body_copy));
        if (auto opened = http->Open(method, url); !opened) {
            ESP_LOGW(TAG, "OTA open failed (attempt %d/3): %s", attempt, opened.error().ToString().c_str());
            last_err = opened;
        } else {
            auto status_code = http->GetStatusCode();
            if (!status_code) {
                ESP_LOGW(TAG, "OTA status read failed (attempt %d/3): %s", attempt, status_code.error().ToString().c_str());
                last_err = std::unexpected(status_code.error());
            } else if (*status_code != 200) {
                ESP_LOGW(TAG, "OTA HTTP %d (attempt %d/3)", *status_code, attempt);
                last_err = std::unexpected(NetworkError::HttpFailed(*status_code));
            } else {
                data = http->ReadAll();
                http->Close();
                fetched = true;
                break;
            }
            http->Close();
        }
        if (attempt < 3) {
            vTaskDelay(pdMS_TO_TICKS(attempt * 1000));
        }
    }
    if (!fetched) {
        return last_err;
    }`;

const CACHE_SNIPPET = `    cJSON *lan_ota_item = cJSON_GetObjectItem(root, "lan_ota_url");
    if (cJSON_IsString(lan_ota_item) && lan_ota_item->valuestring != NULL) {
        std::string next_lan = lan_ota_item->valuestring;
        if (next_lan.empty() || (next_lan.rfind("http://", 0) == 0 && next_lan.size() < 256)) {
            Settings wifi_settings("wifi", true);
            if (wifi_settings.GetString("lan_ota_url") != next_lan) {
                wifi_settings.SetString("lan_ota_url", next_lan);
            }
        }
    }

    cJSON_Delete(root);`;

/**
 * Surgically patches `xiaozhi-esp32/main/ota.cc` so `Ota::CheckVersion()`:
 * 1. Tries cached NVS `lan_ota_url` first for instant zero-cold-start LAN boot.
 * 2. Falls back to primary `ota_url` with 3 automatic backoff retries (1s -> 2s).
 * 3. Persists/clears `lan_ota_url` returned by Hub `/api/devices/ota`.
 */
export function patchOtaRetrySource(source) {
  const text = String(source || '');
  if (!text.includes('Ota::CheckVersion()')) {
    throw new Error('Unexpected ota.cc: missing Ota::CheckVersion().');
  }
  if (text.includes(PATCH_MARKER)) {
    return { changed: false, source: text };
  }
  if (!FETCH_BLOCK_RE.test(text)) {
    throw new Error('Could not locate Ota::CheckVersion() HTTP request block in ota.cc.');
  }
  let patched = text.replace(FETCH_BLOCK_RE, REPLACEMENT_FETCH_BLOCK);
  const deleteMarker = '    cJSON_Delete(root);\n    return {};';
  const crlfDeleteMarker = '    cJSON_Delete(root);\r\n    return {};';
  if (patched.includes(deleteMarker)) {
    patched = patched.replace(deleteMarker, `${CACHE_SNIPPET}\n    return {};`);
  } else if (patched.includes(crlfDeleteMarker)) {
    patched = patched.replace(crlfDeleteMarker, `${CACHE_SNIPPET}\r\n    return {};`);
  } else {
    throw new Error('Could not locate cJSON_Delete(root) epilogue in Ota::CheckVersion().');
  }
  return { changed: true, source: patched };
}

const UPGRADE_PATCH_MARKER = 'STACKCHAN_UPGRADE_VERSION_RETRY_PATCHED';

const UPGRADE_BLOCK_RE = /bool\s+upgrade_success\s*=\s*Ota::Upgrade\(\s*upgrade_url\s*,[\s\S]*?\}\);\s*\n\s*if\s*\(\s*!upgrade_success\s*\)\s*\{[\s\S]*?Alert\(\s*Lang::Strings::ERROR\s*,\s*Lang::Strings::UPGRADE_FAILED\s*,/;

const REPLACEMENT_UPGRADE_BLOCK = `/* ${UPGRADE_PATCH_MARKER} */
    std::string ver_tag = version.empty() ? version_info : ("v" + version);
    bool upgrade_success = false;
    for (int attempt = 1; attempt <= 2; ++attempt) {
        if (attempt > 1) {
            std::string retry_msg = ver_tag + " Retry 2/2...";
            ESP_LOGW(TAG, "Retrying firmware download (%s)", retry_msg.c_str());
            display->SetChatMessage("system", retry_msg.c_str());
            vTaskDelay(pdMS_TO_TICKS(2000));
        }
        upgrade_success = Ota::Upgrade(upgrade_url, [this, display, ver_tag](int progress, size_t speed) {
            char buffer[96];
            snprintf(buffer, sizeof(buffer), "%s %d%% %uKB/s", ver_tag.c_str(), progress, (unsigned)(speed / 1024));
            Schedule([display, message = std::string(buffer)]() {
                display->SetChatMessage("system", message.c_str());
            });
        });
        if (upgrade_success) break;
    }

    if (!upgrade_success) {
        // Upgrade failed, restart audio service and continue running
        ESP_LOGE(TAG,
                 "Firmware upgrade failed (%s), restarting audio service and continuing operation...",
                 ver_tag.c_str());
        audio_service_.Start();                              // Restart audio service
        board.SetPowerSaveLevel(PowerSaveLevel::LOW_POWER);  // Restore power save level
        std::string fail_msg = std::string(Lang::Strings::UPGRADE_FAILED) + " (" + ver_tag + ")";
        Alert(Lang::Strings::ERROR, fail_msg.c_str(),`;

export function patchApplicationUpgradeSource(source) {
  const text = String(source || '');
  if (!text.includes('Application::UpgradeFirmware')) {
    throw new Error('Unexpected application.cc: missing Application::UpgradeFirmware.');
  }
  if (text.includes(UPGRADE_PATCH_MARKER)) {
    return { changed: false, source: text };
  }
  if (!UPGRADE_BLOCK_RE.test(text)) {
    throw new Error('Could not locate Ota::Upgrade block in Application::UpgradeFirmware.');
  }
  return { changed: true, source: text.replace(UPGRADE_BLOCK_RE, REPLACEMENT_UPGRADE_BLOCK) };
}

export function patchOtaRetryFile(firmwareDir) {
  const base = path.resolve(firmwareDir);
  const target = path.join(base, 'xiaozhi-esp32', 'main', 'ota.cc');
  if (!fs.existsSync(target)) {
    throw new Error(`ota.cc not found at ${target}`);
  }
  const raw = fs.readFileSync(target, 'utf8');
  const res = patchOtaRetrySource(raw);
  if (res.changed) fs.writeFileSync(target, res.source, 'utf8');
  const appTarget = path.join(base, 'xiaozhi-esp32', 'main', 'application.cc');
  let appChanged = false;
  if (fs.existsSync(appTarget)) {
    const appRes = patchApplicationUpgradeSource(fs.readFileSync(appTarget, 'utf8'));
    if (appRes.changed) { fs.writeFileSync(appTarget, appRes.source, 'utf8'); appChanged = true; }
  }
  return { target, changed: res.changed, appTarget, appChanged };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2] || '.';
  const result = patchOtaRetryFile(dir);
  console.log(`[patch-firmware-ota-retry] ${result.changed ? 'patched' : 'already patched'}: ${result.target}`);
}
