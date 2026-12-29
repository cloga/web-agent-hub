import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  OTA_LAN_SUBNET_MARKER,
  patchOtaRetrySource,
  patchOtaRetryFile,
} from '../scripts/patch-firmware-ota-retry.mjs';

const UPSTREAM_OTA_CC = `#include "ota.h"
#include "system_info.h"
#include "settings.h"
#include "assets/lang_config.h"

#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <cJSON.h>
#include <esp_log.h>
#include <esp_partition.h>
#include <charconv>

#define TAG "Ota"

NetworkResult<> Ota::CheckVersion() {
    auto& board = Board::GetInstance();
    std::string url = GetCheckVersionUrl();
    auto http = SetupHttp();

    std::string data = board.GetSystemInfoJson();
    std::string method = data.length() > 0 ? "POST" : "GET";
    http->SetContent(std::move(data));

    if (auto opened = http->Open(method, url); !opened) {
        return opened;
    }

    auto status_code = http->GetStatusCode();
    if (!status_code || *status_code != 200) {
        return std::unexpected(NetworkError::ProtocolError());
    }

    data = http->ReadAll();
    http->Close();

    cJSON *root = cJSON_Parse(data.c_str());
    cJSON_Delete(root);
    return {};
}
`;

test('patchOtaRetrySource injects esp_netif subnet skip, unsigned IPv4 parse, 2500ms TCP preflight + HTTP timeout, and 3x primary retry idempotently', () => {
  const first = patchOtaRetrySource(UPSTREAM_OTA_CC);
  assert.equal(first.changed, true);
  assert.ok(first.source.includes('#include <esp_log.h>\n#include <esp_netif.h>'));
  assert.ok(first.source.includes('#include <sys/socket.h>'));
  assert.ok(first.source.includes('#include <sys/select.h>'));
  assert.ok(first.source.includes('#include <fcntl.h>'));
  assert.ok(first.source.includes('#include <netdb.h>'));
  assert.ok(first.source.includes('STACKCHAN_AUTO_LAN_OTA_RETRY_PATCHED'));
  assert.ok(first.source.includes(OTA_LAN_SUBNET_MARKER));
  assert.ok(first.source.includes('unsigned int val = 0;'));
  assert.ok(first.source.includes('val > 255u'));
  assert.ok(first.source.includes('esp_netif_get_handle_from_ifkey("WIFI_STA_DEF")'));
  assert.ok(first.source.includes('esp_netif_get_ip_info(sta, &ip_info)'));
  assert.ok(first.source.includes('(cur_ip[i] & cur_mask[i]) != (target_ip[i] & cur_mask[i])'));
  assert.ok(first.source.includes('Skipping cached LAN OTA URL'));
  assert.ok(first.source.includes('O_NONBLOCK'));
  assert.ok(first.source.includes('tv.tv_sec = 2;'));
  assert.ok(first.source.includes('tv.tv_usec = 500000;'));
  assert.ok(first.source.includes('SO_ERROR'));
  assert.ok(first.source.includes('lan_http->SetTimeout(2500);'));
  assert.ok(first.source.includes('attempt <= 3'));
  assert.ok(first.source.includes('cJSON_GetObjectItem(root, "lan_ota_url")'));

  // Idempotent on second application
  const second = patchOtaRetrySource(first.source);
  assert.equal(second.changed, false);
  assert.equal(second.source, first.source);

  // Minimal snippet without #include <esp_log.h> still inserts #include <esp_netif.h> cleanly
  const minimal = [
    'NetworkResult<> Ota::CheckVersion() {',
    '    auto http = SetupHttp();',
    '    std::string data = board.GetSystemInfoJson();',
    '    std::string method = data.length() > 0 ? "POST" : "GET";',
    '    http->SetContent(std::move(data));',
    '    data = http->ReadAll();',
    '    http->Close();',
    '    cJSON_Delete(root);',
    '    return {};',
    '}',
  ].join('\n');
  const minPatched = patchOtaRetrySource(minimal);
  assert.equal(minPatched.changed, true);
  assert.ok(minPatched.source.startsWith('#include <esp_netif.h>\n'));
});

test('patchOtaRetryFile patches xiaozhi-esp32/main/ota.cc on disk idempotently', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-ota-retry-'));
  try {
    const otaDir = path.join(tmpDir, 'xiaozhi-esp32', 'main');
    fs.mkdirSync(otaDir, { recursive: true });
    const otaPath = path.join(otaDir, 'ota.cc');
    fs.writeFileSync(otaPath, UPSTREAM_OTA_CC, 'utf8');

    const r1 = patchOtaRetryFile(tmpDir);
    assert.equal(r1.changed, true);
    const content = fs.readFileSync(otaPath, 'utf8');
    assert.ok(content.includes(OTA_LAN_SUBNET_MARKER));
    assert.ok(content.includes('lan_http->SetTimeout(2500);'));

    const r2 = patchOtaRetryFile(tmpDir);
    assert.equal(r2.changed, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('build-stackchan-firmware.yml OTA retry step stays in sync with patch-firmware-ota-retry.mjs without L3 keywords', () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const wfPath = path.resolve(testDir, '../../../.github/workflows/build-stackchan-firmware.yml');
  const wfText = fs.readFileSync(wfPath, 'utf8');

  const stepStart = wfText.indexOf('- name: Apply optional LAN-first OTA caching & 3x auto-retry patch');
  assert.ok(stepStart >= 0, 'Expected LAN-first OTA retry step');
  const nextStep = wfText.indexOf('\n      - name:', stepStart + 1);
  const stepBlock = nextStep >= 0 ? wfText.slice(stepStart, nextStep) : wfText.slice(stepStart);

  assert.ok(stepBlock.includes('#include <esp_netif.h>'));
  assert.ok(stepBlock.includes('#include <sys/socket.h>'));
  assert.ok(stepBlock.includes(OTA_LAN_SUBNET_MARKER));
  assert.ok(stepBlock.includes('unsigned int val = 0;'));
  assert.ok(stepBlock.includes('esp_netif_get_handle_from_ifkey("WIFI_STA_DEF")'));
  assert.ok(stepBlock.includes('O_NONBLOCK'));
  assert.ok(stepBlock.includes('SO_ERROR'));
  assert.ok(stepBlock.includes('lan_http->SetTimeout(2500);'));
  assert.ok(stepBlock.includes('Skipping cached LAN OTA URL'));
  assert.equal(stepBlock.includes('secrets.'), false);
  assert.equal(stepBlock.includes('permissions:'), false);
  assert.equal(stepBlock.includes('pull_request_target'), false);

  // Verify workflow replacement C++ block matches patch-firmware-ota-retry.mjs line-for-line (ignoring YAML indentation)
  const jsPatched = patchOtaRetrySource(UPSTREAM_OTA_CC).source;
  const norm = (s) => s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const pyMatch = stepBlock.match(/replacement = '''([\s\S]*?)'''\r?\n/);
  assert.ok(pyMatch, 'Expected replacement block in workflow Python');
  const wfCppLines = norm(pyMatch[1]);
  const jsStart = jsPatched.indexOf('/* STACKCHAN_AUTO_LAN_OTA_RETRY_PATCHED');
  const jsEnd = jsPatched.indexOf('cJSON *root = cJSON_Parse', jsStart);
  const jsCppLines = norm(jsPatched.slice(jsStart, jsEnd));
  assert.deepEqual(wfCppLines, jsCppLines, 'Workflow C++ block must match patch-firmware-ota-retry.mjs line-for-line');
});
