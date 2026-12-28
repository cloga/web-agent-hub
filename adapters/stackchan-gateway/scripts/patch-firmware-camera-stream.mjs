#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const CAMERA_STREAM_MARKER = 'STACKCHAN_CAMERA_STREAM_PATCHED';

const CAMERA_HEADER_INCLUDES = `#include "esp_video.h"
#include <atomic>
#include <mutex>
#include <string>
#include <freertos/FreeRTOS.h>
#include <freertos/semphr.h>
#include <freertos/task.h>`;

const CAMERA_HEADER_MEMBERS = `    int GetFrameFormat() const
    {
        return frame_.format;
    }

    /* ${CAMERA_STREAM_MARKER} */
    ~StackChanCamera() override;
    void SetExplainUrl(const std::string& url, const std::string& token) override;
    bool SetStream(bool enabled, int interval_ms = 400, int quality = 35, int max_duration_sec = 600);
    bool IsStreaming() const
    {
        return stream_enabled_.load();
    }

private:
    void StreamLoop();

    std::mutex stream_mutex_;
    std::string stream_url_;
    std::string stream_token_;
    std::atomic<bool> stream_enabled_{false};
    std::atomic<int> stream_interval_ms_{400};
    std::atomic<int> stream_quality_{35};
    std::atomic<int64_t> stream_deadline_us_{0};
    TaskHandle_t stream_task_         = nullptr;
    SemaphoreHandle_t stream_done_sem_ = nullptr;
};`;

const CAMERA_SOURCE_EXTRA_INCLUDES = `#include "hal_bridge.h"
#include "board.h"
#include "system_info.h"
#include <esp_log.h>
#include <esp_timer.h>
#include <jpg/image_to_jpeg.h>
#include <algorithm>
#include <cstdlib>`;

const CAMERA_SOURCE_IMPL = `
/* ${CAMERA_STREAM_MARKER} */
static const char* kCamStreamTag = "StackChanCamStream";

StackChanCamera::~StackChanCamera()
{
    SemaphoreHandle_t wait_sem = nullptr;
    {
        std::lock_guard<std::mutex> lock(stream_mutex_);
        stream_enabled_.store(false);
        if (stream_task_ != nullptr) {
            wait_sem = stream_done_sem_;
        }
    }
    if (wait_sem != nullptr) {
        xSemaphoreTake(wait_sem, portMAX_DELAY);
    }
    {
        std::lock_guard<std::mutex> lock(stream_mutex_);
        if (stream_done_sem_ != nullptr) {
            vSemaphoreDelete(stream_done_sem_);
            stream_done_sem_ = nullptr;
        }
    }
}

void StackChanCamera::SetExplainUrl(const std::string& url, const std::string& token)
{
    EspVideo::SetExplainUrl(url, token);
    std::lock_guard<std::mutex> lock(stream_mutex_);
    stream_url_   = url;
    stream_token_ = token;
}

bool StackChanCamera::SetStream(bool enabled, int interval_ms, int quality, int max_duration_sec)
{
    const int safe_interval = std::clamp(interval_ms, 250, 5000);
    const int safe_quality  = std::clamp(quality, 15, 60);
    const int safe_duration = std::clamp(max_duration_sec, 10, 3600);

    std::lock_guard<std::mutex> lock(stream_mutex_);
    if (!enabled) {
        stream_enabled_.store(false);
        ESP_LOGI(kCamStreamTag, "Camera stream stop requested");
        return true;
    }
    if (stream_url_.empty()) {
        ESP_LOGW(kCamStreamTag, "Cannot start camera stream: vision URL not configured");
        return false;
    }

    stream_interval_ms_.store(safe_interval);
    stream_quality_.store(safe_quality);
    stream_deadline_us_.store(esp_timer_get_time() + static_cast<int64_t>(safe_duration) * 1000000LL);
    stream_enabled_.store(true);

    if (stream_task_ == nullptr) {
        if (stream_done_sem_ == nullptr) {
            stream_done_sem_ = xSemaphoreCreateBinary();
            if (stream_done_sem_ == nullptr) {
                stream_enabled_.store(false);
                ESP_LOGE(kCamStreamTag, "Failed to allocate cam_stream semaphore");
                return false;
            }
        }
        (void)xSemaphoreTake(stream_done_sem_, 0);
        BaseType_t created = xTaskCreate(
            [](void* arg) {
                auto* self = static_cast<StackChanCamera*>(arg);
                self->StreamLoop();
                vTaskDelete(nullptr);
            },
            "cam_stream", 8192, this, 2, &stream_task_);
        if (created != pdPASS) {
            stream_task_ = nullptr;
            stream_enabled_.store(false);
            ESP_LOGE(kCamStreamTag, "Failed to create cam_stream task");
            return false;
        }
    }
    ESP_LOGI(kCamStreamTag, "Camera stream active: interval=%dms quality=%d max_sec=%d",
             safe_interval, safe_quality, safe_duration);
    return true;
}

void StackChanCamera::StreamLoop()
{
    int consecutive_errors = 0;

    auto finish_locked = [this]() {
        stream_enabled_.store(false);
        stream_task_ = nullptr;
        if (stream_done_sem_ != nullptr) {
            xSemaphoreGive(stream_done_sem_);
        }
    };

    while (true) {
        const int64_t frame_start_us = esp_timer_get_time();
        const int interval_ms        = stream_interval_ms_.load();
        bool stop_on_errors          = false;

        {
            std::string url;
            std::string token;
            {
                std::lock_guard<std::mutex> lock(stream_mutex_);
                if (!stream_enabled_.load() || stream_url_.empty()) {
                    finish_locked();
                    return;
                }
                if (frame_start_us >= stream_deadline_us_.load()) {
                    ESP_LOGI(kCamStreamTag, "Camera stream auto-stopped after max duration");
                    finish_locked();
                    return;
                }
                url   = stream_url_;
                token = stream_token_;
            }

            const int quality = stream_quality_.load();

            struct JpegGuard {
                uint8_t* ptr = nullptr;
                ~JpegGuard()
                {
                    if (ptr != nullptr) free(ptr);
                }
            } jpeg;
            size_t jpeg_len = 0;
            bool encoded    = false;

            {
                auto frame_lock = TryLockFrame();
                if (frame_lock.owns_lock() && StreamCaptures()) {
                    const uint8_t* frame_data = GetFrameData();
                    const size_t frame_size   = GetFrameSize();
                    const int width           = GetFrameWidth();
                    const int height          = GetFrameHeight();
                    const int format          = GetFrameFormat();
                    if (frame_data != nullptr && frame_size > 0 && width > 0 && height > 0) {
                        encoded = image_to_jpeg(const_cast<uint8_t*>(frame_data), frame_size, width, height,
                                                static_cast<v4l2_pix_fmt_t>(format), quality, &jpeg.ptr, &jpeg_len);
                    }
                }
            }

            if (encoded && jpeg.ptr != nullptr && jpeg_len > 0 && stream_enabled_.load()) {
                bool uploaded = false;
                auto network  = Board::GetInstance().GetNetwork();
                auto http     = network ? network->CreateHttp(3) : nullptr;
                if (http) {
                    http->SetTimeout(3000);
                    http->SetHeader("Device-Id", SystemInfo::GetMacAddress().c_str());
                    http->SetHeader("Client-Id", Board::GetInstance().GetUuid().c_str());
                    if (!token.empty()) {
                        http->SetHeader("Authorization", "Bearer " + token);
                    }
                    http->SetHeader("Content-Type", "image/jpeg");
                    http->SetHeader("Transfer-Encoding", "chunked");
                    http->SetHeader("X-Stream-Frame", "1");
                    if (auto opened = http->Open("POST", url); opened) {
                        auto w1 = http->Write(reinterpret_cast<const char*>(jpeg.ptr), jpeg_len);
                        auto w2 = (w1 && *w1 > 0) ? http->Write("", 0) : w1;
                        if (w1 && *w1 > 0 && w2) {
                            auto sc = http->GetStatusCode();
                            if (sc && *sc == 200) {
                                char drain[256];
                                (void)http->Read(drain, sizeof(drain));
                                uploaded = true;
                            }
                        }
                        http->Close();
                    }
                }
                if (uploaded) {
                    consecutive_errors = 0;
                } else {
                    consecutive_errors += 1;
                    if (consecutive_errors >= 5) {
                        ESP_LOGW(kCamStreamTag, "Stopping camera stream after %d consecutive upload errors",
                                 consecutive_errors);
                        stop_on_errors = true;
                    }
                }
            }
        }

        if (stop_on_errors) {
            std::lock_guard<std::mutex> lock(stream_mutex_);
            finish_locked();
            return;
        }

        const int elapsed_ms = static_cast<int>((esp_timer_get_time() - frame_start_us) / 1000);
        int remaining_ms     = std::max(40, interval_ms - elapsed_ms);
        while (remaining_ms > 0 && stream_enabled_.load()) {
            const int step = std::min(50, remaining_ms);
            vTaskDelay(pdMS_TO_TICKS(step));
            remaining_ms -= step;
        }
    }
}
`;

const HAL_MCP_CAMERA_STREAM_TOOL = `
    /* ${CAMERA_STREAM_MARKER} */
    mclog::tagInfo(_tag, "add camera.set_stream tool");
    mcp_server.AddTool(
        "self.camera.set_stream",
        "Start or stop silent low-FPS JPEG streaming from the camera to the paired vision gateway.",
        PropertyList({Property("enabled", kPropertyTypeBoolean, false),
                      Property("interval_ms", kPropertyTypeInteger, 400, 250, 5000),
                      Property("quality", kPropertyTypeInteger, 35, 15, 60),
                      Property("max_duration_sec", kPropertyTypeInteger, 600, 10, 3600)}),
        [](const PropertyList& properties) -> ReturnValue {
            bool enabled         = properties["enabled"].value<bool>();
            int interval_ms      = properties["interval_ms"].value<int>();
            int quality          = properties["quality"].value<int>();
            int max_duration_sec = properties["max_duration_sec"].value<int>();
            auto* cam            = hal_bridge::board_get_camera();
            if (cam == nullptr) return false;
            return cam->SetStream(enabled, interval_ms, quality, max_duration_sec);
        });
}`;

function replaceOnce(text, pattern, replacement, label) {
  if (!text.includes(pattern)) {
    throw new Error(`Could not locate ${label}.`);
  }
  return text.replace(pattern, replacement);
}

export function patchStackChanCameraHeader(source) {
  const text = String(source || '');
  if (!text.includes('class StackChanCamera')) {
    throw new Error('Unexpected stackchan_camera.h: missing class StackChanCamera.');
  }
  if (text.includes(CAMERA_STREAM_MARKER)) {
    return { changed: false, source: text };
  }
  let patched = replaceOnce(
    text,
    '#include "esp_video.h"',
    CAMERA_HEADER_INCLUDES,
    '#include "esp_video.h" in stackchan_camera.h',
  );
  patched = replaceOnce(
    patched,
    '    int GetFrameFormat() const\n    {\n        return frame_.format;\n    }\n};',
    CAMERA_HEADER_MEMBERS,
    'GetFrameFormat() closing in stackchan_camera.h',
  );
  return { changed: true, source: patched };
}

export function patchStackChanCameraSource(source) {
  const text = String(source || '');
  if (!text.includes('StackChanCamera::StreamCaptures()')) {
    throw new Error('Unexpected stackchan_camera.cc: missing StackChanCamera::StreamCaptures().');
  }
  if (text.includes(CAMERA_STREAM_MARKER)) {
    return { changed: false, source: text };
  }
  let patched = replaceOnce(
    text,
    '#include "hal_bridge.h"',
    CAMERA_SOURCE_EXTRA_INCLUDES,
    '#include "hal_bridge.h" in stackchan_camera.cc',
  );
  patched = `${patched.trimEnd()}\n${CAMERA_SOURCE_IMPL}`;
  return { changed: true, source: patched };
}

export function patchHalMcpCameraStreamSource(source) {
  const text = String(source || '');
  if (!text.includes('void Hal::xiaozhi_mcp_init()')) {
    throw new Error('Unexpected hal_mcp.cpp: missing Hal::xiaozhi_mcp_init().');
  }
  if (text.includes(CAMERA_STREAM_MARKER)) {
    return { changed: false, source: text };
  }
  let patched = text;
  if (!patched.includes('#include "board/hal_bridge.h"')) {
    patched = replaceOnce(
      patched,
      '#include "hal.h"',
      '#include "hal.h"\n#include "board/hal_bridge.h"',
      '#include "hal.h" in hal_mcp.cpp',
    );
  }
  const lastBrace = patched.lastIndexOf('}');
  if (lastBrace < 0) {
    throw new Error('Could not locate closing brace of Hal::xiaozhi_mcp_init() in hal_mcp.cpp.');
  }
  patched = `${patched.slice(0, lastBrace).trimEnd()}\n${HAL_MCP_CAMERA_STREAM_TOOL}\n`;
  return { changed: true, source: patched };
}

export function patchCameraStreamFiles(firmwareDir) {
  const root = path.resolve(firmwareDir);
  const targets = [
    { file: path.join(root, 'main', 'hal', 'board', 'stackchan_camera.h'), fn: patchStackChanCameraHeader },
    { file: path.join(root, 'main', 'hal', 'board', 'stackchan_camera.cc'), fn: patchStackChanCameraSource },
    { file: path.join(root, 'main', 'hal', 'hal_mcp.cpp'), fn: patchHalMcpCameraStreamSource },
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
  for (const r of patchCameraStreamFiles(dir)) {
    console.log(`[patch-firmware-camera-stream] ${r.changed ? 'patched' : 'already patched'}: ${r.target}`);
  }
}
