import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CAMERA_STREAM_MARKER,
  patchStackChanCameraHeader,
  patchStackChanCameraSource,
  patchHalMcpCameraStreamSource,
  patchCameraStreamFiles,
} from '../scripts/patch-firmware-camera-stream.mjs';
import { patchHalMcpSource } from '../scripts/patch-firmware-werewolf-hud.mjs';

const UPSTREAM_CAMERA_HEADER = `#pragma once
#include "esp_video.h"

class StackChanCamera : public EspVideo {
public:
    using EspVideo::EspVideo;

    bool Capture() override;
    bool StreamCaptures();

    auto TryLockFrame()
    {
        return std::unique_lock<std::recursive_mutex>(capture_mutex_, std::try_to_lock);
    }
    const uint8_t* GetFrameData() const
    {
        return frame_.data;
    }
    size_t GetFrameSize() const
    {
        return frame_.len;
    }
    int GetFrameWidth() const
    {
        return frame_.width;
    }
    int GetFrameHeight() const
    {
        return frame_.height;
    }
    int GetFrameFormat() const
    {
        return frame_.format;
    }
};
`;

const UPSTREAM_CAMERA_SOURCE = `#include "stackchan_camera.h"
#include "assets/assets.h"
#include "hal_bridge.h"

bool StackChanCamera::Capture()
{
    hal_bridge::app_play_sound(OGG_CAMERA_SHUTTER);
    return EspVideo::Capture();
}

bool StackChanCamera::StreamCaptures()
{
    return CaptureFrame(false, 0);
}
`;

const UPSTREAM_HAL_MCP = `#include "hal.h"
#include <mooncake_log.h>
#include <mcp_server.h>
#include <stackchan/stackchan.h>

void Hal::xiaozhi_mcp_init()
{
    auto& mcp_server = McpServer::GetInstance();
    mcp_server.AddTool("self.robot.stop_reminder", "Stop a reminder by ID.",
                       PropertyList({Property("id", kPropertyTypeInteger, -1)}),
                       [this](const PropertyList& properties) -> ReturnValue {
                           return true;
                       });
}
`;

test('patchStackChanCameraHeader adds SetExplainUrl override, SetStream, and thread-safe members idempotently', () => {
  const first = patchStackChanCameraHeader(UPSTREAM_CAMERA_HEADER);
  assert.equal(first.changed, true);
  assert.ok(first.source.includes(CAMERA_STREAM_MARKER));
  assert.ok(first.source.includes('#include <atomic>'));
  assert.ok(first.source.includes('void SetExplainUrl(const std::string& url, const std::string& token) override;'));
  assert.ok(first.source.includes('bool SetStream(bool enabled, int interval_ms = 400, int quality = 35, int max_duration_sec = 600);'));
  assert.ok(first.source.includes('#include <freertos/semphr.h>'));
  assert.ok(first.source.includes('SemaphoreHandle_t stream_done_sem_ = nullptr;'));
  assert.ok(first.source.includes('~StackChanCamera() override;'));

  const second = patchStackChanCameraHeader(first.source);
  assert.equal(second.changed, false);
  assert.equal(second.source, first.source);
});

test('patchStackChanCameraSource implements silent TryLockFrame + StreamCaptures loop with bounded errors and timeout', () => {
  const first = patchStackChanCameraSource(UPSTREAM_CAMERA_SOURCE);
  assert.equal(first.changed, true);
  assert.ok(first.source.includes(CAMERA_STREAM_MARKER));
  assert.ok(first.source.includes('EspVideo::SetExplainUrl(url, token)'));
  assert.ok(first.source.includes('TryLockFrame()'));
  assert.ok(first.source.includes('StreamCaptures()'));
  assert.ok(first.source.includes('image_to_jpeg('));
  assert.ok(first.source.includes('http->SetHeader("Content-Type", "image/jpeg")'));
  assert.ok(first.source.includes('http->SetHeader("X-Stream-Frame", "1")'));
  assert.ok(first.source.includes('consecutive_errors >= 5'));
  assert.ok(first.source.includes('frame_start_us >= stream_deadline_us_.load()'));
  assert.ok(first.source.includes('xSemaphoreTake(wait_sem, portMAX_DELAY)'));
  assert.ok(first.source.includes('xSemaphoreGive(stream_done_sem_)'));
  assert.ok(!first.source.includes('xSemaphoreGive(done_sem)'));
  assert.ok(first.source.includes('"cam_stream", 8192'));

  const second = patchStackChanCameraSource(first.source);
  assert.equal(second.changed, false);
  assert.equal(second.source, first.source);
});

test('patchHalMcpCameraStreamSource composes cleanly with werewolf HUD patch and registers self.camera.set_stream', () => {
  const afterWerewolf = patchHalMcpSource(UPSTREAM_HAL_MCP).source;
  const first = patchHalMcpCameraStreamSource(afterWerewolf);
  assert.equal(first.changed, true);
  assert.ok(first.source.includes('#include "board/hal_bridge.h"'));
  assert.ok(first.source.includes('"self.screen.set_werewolf_hud"'));
  assert.ok(first.source.includes('"self.camera.set_stream"'));
  assert.ok(first.source.includes('hal_bridge::board_get_camera()'));
  assert.ok(first.source.includes('cam->SetStream(enabled, interval_ms, quality, max_duration_sec)'));

  const second = patchHalMcpCameraStreamSource(first.source);
  assert.equal(second.changed, false);
  assert.equal(second.source, first.source);
});

test('patchCameraStreamFiles patches all 3 firmware files on disk idempotently and rejects unexpected inputs', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-cam-patch-'));
  try {
    const boardDir = path.join(tmpDir, 'main', 'hal', 'board');
    fs.mkdirSync(boardDir, { recursive: true });
    fs.writeFileSync(path.join(boardDir, 'stackchan_camera.h'), UPSTREAM_CAMERA_HEADER);
    fs.writeFileSync(path.join(boardDir, 'stackchan_camera.cc'), UPSTREAM_CAMERA_SOURCE);
    fs.writeFileSync(path.join(tmpDir, 'main', 'hal', 'hal_mcp.cpp'), UPSTREAM_HAL_MCP);

    const run1 = patchCameraStreamFiles(tmpDir);
    assert.equal(run1.length, 3);
    assert.ok(run1.every((r) => r.changed));

    const run2 = patchCameraStreamFiles(tmpDir);
    assert.ok(run2.every((r) => !r.changed));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  assert.throws(() => patchStackChanCameraHeader('int x;'), /missing class StackChanCamera/);
  assert.throws(() => patchStackChanCameraSource('int x;'), /missing StackChanCamera::StreamCaptures/);
  assert.throws(() => patchHalMcpCameraStreamSource('int x;'), /missing Hal::xiaozhi_mcp_init/);
});
