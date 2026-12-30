import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DUAL_MIC_DOA_MARKER,
  patchCoreS3AudioCodecHeaderSource,
  patchCoreS3AudioCodecSource,
  patchHalMcpDualMicDoaSource,
  patchFirmwareDualMicDoa,
} from '../scripts/patch-firmware-dual-mic-doa.mjs';

const SAMPLE_HEADER = `#ifndef _BOX_AUDIO_CODEC_H
#define _BOX_AUDIO_CODEC_H

#include "audio_codec.h"
#include <esp_codec_dev.h>

class CoreS3AudioCodec : public AudioCodec {
private:
    esp_codec_dev_handle_t output_dev_ = nullptr;
    esp_codec_dev_handle_t input_dev_ = nullptr;

public:
    virtual void EnableInput(bool enable) override;
    virtual void EnableOutput(bool enable) override;
};
#endif
`;

const SAMPLE_CC = `#include "cores3_audio_codec.h"
#include <driver/i2c_master.h>
#include <driver/i2s_tdm.h>
#include <esp_log.h>

#define TAG "CoreS3AudioCodec"

void CoreS3AudioCodec::EnableInput(bool enable) {
    if (enable) {
        esp_codec_dev_sample_info_t fs = {
            .bits_per_sample = 16,
            .channel = 4,
            .channel_mask = ESP_CODEC_DEV_MAKE_CHANNEL_MASK(0),
            .sample_rate = (uint32_t)output_sample_rate_,
            .mclk_multiple = 0,
        };
        if (input_reference_) {
            fs.channel_mask |= ESP_CODEC_DEV_MAKE_CHANNEL_MASK(1);
        }
        ESP_ERROR_CHECK(esp_codec_dev_open(input_dev_, &fs));
        ESP_ERROR_CHECK(esp_codec_dev_set_in_channel_gain(input_dev_, ESP_CODEC_DEV_MAKE_CHANNEL_MASK(0), input_gain_));
    }
}

int CoreS3AudioCodec::Read(int16_t* dest, int samples) {
    if (!input_enabled_ || samples <= 0) {
        return 0;
    }
    const int result = esp_codec_dev_read(input_dev_, dest, samples * sizeof(*dest));
    if (result != ESP_CODEC_DEV_OK) {
        ESP_ERROR_CHECK_WITHOUT_ABORT(result);
        return 0;
    }
    return samples;
}

int CoreS3AudioCodec::Write(const int16_t* data, int samples) {
    if (!output_enabled_ || samples <= 0)
        return 0;
    return samples;
}
`;

const SAMPLE_HAL_MCP = `#include "hal.h"
#include <mcp_server.h>
#include <stackchan/stackchan.h>

void Hal::xiaozhi_mcp_init() {
    auto& mcp_server = McpServer::GetInstance();
    mcp_server.AddTool("self.robot.set_head_angles", "desc", PropertyList({}),
                       [this](const PropertyList& properties) -> ReturnValue {
                           int yaw = 0; int speed = 150;
                           if (yaw != -9999) {
                               motion.yawServo().moveWithSpeed(yaw * 10, speed);
                           }
                           return true;
                       });

    mclog::tagInfo(_tag, "add robot.set_led_color tool");
}
`;

test('patch-firmware-dual-mic-doa patches header, codec, and hal_mcp cleanly and idempotently', () => {
  const h1 = patchCoreS3AudioCodecHeaderSource(SAMPLE_HEADER);
  assert.equal(h1.changed, true);
  assert.match(h1.source, new RegExp(DUAL_MIC_DOA_MARKER));
  assert.match(h1.source, /struct CoreS3DoaStatus/);
  assert.match(h1.source, /SetDoaTurnCallback/);
  assert.equal(patchCoreS3AudioCodecHeaderSource(h1.source).changed, false);

  const c1 = patchCoreS3AudioCodecSource(SAMPLE_CC);
  assert.equal(c1.changed, true);
  assert.match(c1.source, /ESP_CODEC_DEV_MAKE_CHANNEL_MASK\(2\)/);
  assert.match(c1.source, /ESP_CODEC_DEV_MAKE_CHANNEL_MASK\(0\) \| ESP_CODEC_DEV_MAKE_CHANNEL_MASK\(1\)/);
  assert.match(c1.source, /s_last_audio_write_ms\.store/);
  assert.match(c1.source, /kDoaSpeakerTailMs/);
  assert.match(c1.source, /kDoaHpfAlpha/);
  assert.match(c1.source, /kDoaMinSpeechRms = 600/);
  assert.match(c1.source, /kDoaMinSnrRatio = 2\.5/);
  assert.match(c1.source, /kDoaMinNcc = 0\.45f/);
  assert.match(c1.source, /kDoaRequiredStreak = 2/);
  assert.match(c1.source, /FeedDualMicDoa/);
  assert.equal(patchCoreS3AudioCodecSource(c1.source).changed, false);

  const m1 = patchHalMcpDualMicDoaSource(SAMPLE_HAL_MCP);
  assert.equal(m1.changed, true);
  assert.match(m1.source, /if \(yaw != 0\) CoreS3AudioCodec::NotifyManualHeadMove\(\)/);
  assert.match(m1.source, /self\.robot\.get_doa_status/);
  assert.match(m1.source, /"noise_floor":\{\}/);
  assert.match(m1.source, /"turns":\{\}/);
  assert.match(m1.source, /self\.robot\.set_doa_tracking/);
  assert.match(m1.source, /kDeviceStateListening/);
  assert.equal(patchHalMcpDualMicDoaSource(m1.source).changed, false);
});

test('patchFirmwareDualMicDoa updates files on disk in a simulated firmware tree', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-doa-fw-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const codecDir = path.join(tmpDir, 'xiaozhi-esp32', 'main', 'boards', 'm5stack', 'core-s3');
  const halDir = path.join(tmpDir, 'main', 'hal');
  fs.mkdirSync(codecDir, { recursive: true });
  fs.mkdirSync(halDir, { recursive: true });
  fs.writeFileSync(path.join(codecDir, 'cores3_audio_codec.h'), SAMPLE_HEADER, 'utf8');
  fs.writeFileSync(path.join(codecDir, 'cores3_audio_codec.cc'), SAMPLE_CC, 'utf8');
  fs.writeFileSync(path.join(halDir, 'hal_mcp.cpp'), SAMPLE_HAL_MCP, 'utf8');

  const res1 = patchFirmwareDualMicDoa(tmpDir);
  assert.equal(res1.every((r) => r.changed), true);
  const res2 = patchFirmwareDualMicDoa(tmpDir);
  assert.equal(res2.every((r) => !r.changed), true);
});
