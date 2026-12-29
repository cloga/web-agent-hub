#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const PATCH_MARKER = 'STACKCHAN_AUTO_LAN_OTA_RETRY_PATCHED';
export const OTA_LAN_SUBNET_MARKER = 'STACKCHAN_OTA_LAN_SUBNET_GUARD';

const REQUIRED_HEADERS = [
  '#include <esp_netif.h>',
  '#include <arpa/inet.h>',
  '#include <errno.h>',
  '#include <fcntl.h>',
  '#include <netdb.h>',
  '#include <sys/select.h>',
  '#include <sys/socket.h>',
  '#include <unistd.h>',
];

const FETCH_BLOCK_RE = /auto\s+http\s*=\s*SetupHttp\(\);\s*std::string\s+data\s*=\s*board\.GetSystemInfoJson\(\);\s*std::string\s+method\s*=\s*data\.length\(\)\s*>\s*0\s*\?\s*"POST"\s*:\s*"GET";\s*http->SetContent\(std::move\(data\)\);[\s\S]*?data\s*=\s*http->ReadAll\(\);\s*http->Close\(\);/;

const REPLACEMENT_FETCH_BLOCK = `/* ${PATCH_MARKER} ${OTA_LAN_SUBNET_MARKER} */
    std::string sys_info = board.GetSystemInfoJson();
    std::string method = sys_info.length() > 0 ? "POST" : "GET";
    std::string data;
    bool fetched = false;
    NetworkResult<> last_err = std::unexpected(NetworkError::ProtocolError());

    {
        Settings wifi_settings("wifi", false);
        std::string lan_url = wifi_settings.GetString("lan_ota_url");
        if (lan_url.rfind("http://", 0) == 0 && lan_url != url) {
            auto parse_ipv4 = [](const std::string& s, uint8_t out[4]) -> bool {
                size_t pos = 0;
                for (int i = 0; i < 4; ++i) {
                    size_t dot = (i < 3) ? s.find('.', pos) : s.size();
                    if (i < 3 && dot == std::string::npos) return false;
                    size_t len = dot - pos;
                    if (len == 0 || len > 3 || (len > 1 && s[pos] == '0')) return false;
                    unsigned int val = 0;
                    auto [ptr, ec] = std::from_chars(s.data() + pos, s.data() + dot, val);
                    if (ec != std::errc() || ptr != s.data() + dot || val > 255u) return false;
                    out[i] = static_cast<uint8_t>(val);
                    pos = dot + 1;
                }
                return true;
            };

            bool skip_lan = false;
            size_t host_start = 7;
            size_t host_end = lan_url.find_first_of(":/?#", host_start);
            std::string lan_host = lan_url.substr(
                host_start, host_end == std::string::npos ? std::string::npos : host_end - host_start);
            uint16_t lan_port = 80;
            if (host_end != std::string::npos && lan_url[host_end] == ':') {
                size_t port_start = host_end + 1;
                size_t port_end = lan_url.find_first_of("/?#", port_start);
                size_t port_len = (port_end == std::string::npos ? lan_url.size() : port_end) - port_start;
                unsigned int port_val = 0;
                auto [pptr, pec] = std::from_chars(
                    lan_url.data() + port_start, lan_url.data() + port_start + port_len, port_val);
                if (port_len == 0 || pec != std::errc() || pptr != lan_url.data() + port_start + port_len
                    || port_val < 1u || port_val > 65535u) {
                    skip_lan = true;
                } else {
                    lan_port = static_cast<uint16_t>(port_val);
                }
            }

            uint8_t target_ip[4] = {0, 0, 0, 0};
            bool is_literal_ip = !skip_lan && parse_ipv4(lan_host, target_ip);
            if (is_literal_ip) {
                uint8_t cur_ip[4] = {0, 0, 0, 0};
                uint8_t cur_mask[4] = {255, 255, 255, 0};
                bool have_cur_ip = false;
                if (esp_netif_t* sta = esp_netif_get_handle_from_ifkey("WIFI_STA_DEF")) {
                    esp_netif_ip_info_t ip_info{};
                    if (esp_netif_get_ip_info(sta, &ip_info) == ESP_OK && ip_info.ip.addr != 0) {
                        const uint8_t* ip_b = reinterpret_cast<const uint8_t*>(&ip_info.ip.addr);
                        const uint8_t* mask_b = reinterpret_cast<const uint8_t*>(&ip_info.netmask.addr);
                        for (int i = 0; i < 4; ++i) cur_ip[i] = ip_b[i];
                        if (ip_info.netmask.addr != 0) {
                            for (int i = 0; i < 4; ++i) cur_mask[i] = mask_b[i];
                        }
                        have_cur_ip = true;
                    }
                }
                if (!have_cur_ip && !sys_info.empty()) {
                    cJSON* info_root = cJSON_Parse(sys_info.c_str());
                    if (info_root != NULL) {
                        cJSON* brd = cJSON_GetObjectItem(info_root, "board");
                        cJSON* ip_item = cJSON_IsObject(brd) ? cJSON_GetObjectItem(brd, "ip") : NULL;
                        if (cJSON_IsString(ip_item) && ip_item->valuestring != NULL) {
                            have_cur_ip = parse_ipv4(ip_item->valuestring, cur_ip);
                        }
                        cJSON_Delete(info_root);
                    }
                }
                if (have_cur_ip) {
                    bool same_subnet = true;
                    for (int i = 0; i < 4; ++i) {
                        if ((cur_ip[i] & cur_mask[i]) != (target_ip[i] & cur_mask[i])) {
                            same_subnet = false;
                            break;
                        }
                    }
                    if (!same_subnet) {
                        skip_lan = true;
                        ESP_LOGI(TAG, "Skipping cached LAN OTA URL (%s): active IP %u.%u.%u.%u is on a different subnet",
                                 lan_url.c_str(), cur_ip[0], cur_ip[1], cur_ip[2], cur_ip[3]);
                    }
                }
            }

            if (!skip_lan && !lan_host.empty()) {
                // EspTcp::Connect hardcodes 10s timeout; bound LAN reachability preflight to 2500ms first.
                struct sockaddr_in probe_sa{};
                bool have_sa = false;
                if (is_literal_ip) {
                    probe_sa.sin_family = AF_INET;
                    probe_sa.sin_port = htons(lan_port);
                    memcpy(&probe_sa.sin_addr.s_addr, target_ip, 4);
                    have_sa = true;
                } else {
                    struct addrinfo hints{};
                    hints.ai_family = AF_INET;
                    hints.ai_socktype = SOCK_STREAM;
                    struct addrinfo* res = nullptr;
                    std::string port_str = std::to_string(lan_port);
                    if (getaddrinfo(lan_host.c_str(), port_str.c_str(), &hints, &res) == 0 && res != nullptr) {
                        if (res->ai_addr != nullptr && res->ai_addrlen >= sizeof(struct sockaddr_in)) {
                            memcpy(&probe_sa, res->ai_addr, sizeof(struct sockaddr_in));
                            have_sa = true;
                        }
                        freeaddrinfo(res);
                    }
                }
                bool tcp_reachable = false;
                if (have_sa) {
                    int fd = socket(AF_INET, SOCK_STREAM, 0);
                    if (fd >= 0) {
                        if (fd < FD_SETSIZE) {
                            int flags = fcntl(fd, F_GETFL, 0);
                            if (flags >= 0 && fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0) {
                                int rc = connect(fd, reinterpret_cast<struct sockaddr*>(&probe_sa), sizeof(probe_sa));
                                if (rc == 0) {
                                    tcp_reachable = true;
                                } else if (errno == EINPROGRESS) {
                                    fd_set wfds;
                                    FD_ZERO(&wfds);
                                    FD_SET(fd, &wfds);
                                    struct timeval tv{};
                                    tv.tv_sec = 2;
                                    tv.tv_usec = 500000;
                                    if (select(fd + 1, nullptr, &wfds, nullptr, &tv) > 0) {
                                        int so_err = -1;
                                        socklen_t so_len = sizeof(so_err);
                                        if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &so_err, &so_len) == 0 && so_err == 0) {
                                            tcp_reachable = true;
                                        }
                                    }
                                }
                            }
                        }
                        close(fd);
                    }
                }
                if (!tcp_reachable) {
                    skip_lan = true;
                    ESP_LOGW(TAG, "Cached LAN OTA TCP preflight failed within 2500ms (%s), falling back to primary OTA URL",
                             lan_url.c_str());
                }
            }

            if (!skip_lan && !lan_host.empty()) {
                ESP_LOGI(TAG, "Trying cached LAN OTA URL first (2500ms timeout): %s", lan_url.c_str());
                auto lan_http = SetupHttp();
                lan_http->SetTimeout(2500);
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
 * 1. Skips cached NVS `lan_ota_url` in 0ms when active Wi-Fi IPv4 is on a different subnet (e.g. mobile hotspot).
 * 2. Runs a bounded 2500ms non-blocking TCP preflight + 2500ms HTTP timeout on same-subnet LAN probes.
 * 3. Falls back to primary `ota_url` with 3 automatic backoff retries (1s -> 2s).
 * 4. Persists/clears `lan_ota_url` returned by Hub `/api/devices/ota`.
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
  let patched = text;
  const missingHeaders = REQUIRED_HEADERS.filter((h) => !patched.includes(h));
  if (missingHeaders.length > 0) {
    const headerBlock = missingHeaders.join('\n');
    if (patched.includes('#include <esp_log.h>')) {
      patched = patched.replace('#include <esp_log.h>', `#include <esp_log.h>\n${headerBlock}`);
    } else if (patched.includes('#include "ota.h"')) {
      patched = patched.replace('#include "ota.h"', `#include "ota.h"\n${headerBlock}`);
    } else {
      patched = `${headerBlock}\n${patched}`;
    }
  }
  patched = patched.replace(FETCH_BLOCK_RE, REPLACEMENT_FETCH_BLOCK);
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
