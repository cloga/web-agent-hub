import fs from 'node:fs';
import path from 'node:path';
import { STACKCHAN_SCREEN, STACKCHAN_CAPTURE_PREVIEW_SEC } from '../src/screenDuration.mjs';

const marker = 'STACKCHAN_SCREEN_IMAGE_V1';
const method = 'void StackChanAvatarDisplay::SetPreviewImage(std::unique_ptr<LvglImage> image)';

const preview = `${method}
{
    SetTimedPreview(std::move(image), ${STACKCHAN_CAPTURE_PREVIEW_SEC * 1000});
}

bool StackChanAvatarDisplay::SetTimedPreview(std::unique_ptr<LvglImage> image, int duration_ms, bool expiry)
{
    DisplayLockGuard lock(this);
    if (!preview_image_ || !preview_timer_) return false;
    // An old timer callback can already be waiting on the display lock.
    if (expiry && (esp_timer_is_active(preview_timer_) || esp_timer_get_time() < preview_deadline_us_)) return true;
    if (!image) {
        esp_timer_stop(preview_timer_);
        preview_deadline_us_ = 0;
        lv_obj_add_flag(preview_image_, LV_OBJ_FLAG_HIDDEN);
        lv_image_set_src(preview_image_, nullptr);
        preview_image_cached_.reset();
        return true;
    }
    const int64_t timeout = std::clamp(duration_ms, ${STACKCHAN_SCREEN.min * 1000}, ${STACKCHAN_SCREEN.max * 1000}) * 1000LL;
    esp_timer_stop(preview_timer_);
    const int64_t deadline = esp_timer_get_time() + timeout;
    if (esp_timer_start_once(preview_timer_, timeout) != ESP_OK) {
        if (preview_deadline_us_) esp_timer_start_once(preview_timer_,
            std::max<int64_t>(1, preview_deadline_us_ - esp_timer_get_time()));
        return false;
    }
    preview_deadline_us_ = deadline;
    auto img_dsc = image->image_dsc();
    lv_image_set_src(preview_image_, img_dsc);
    preview_image_cached_ = std::move(image);
    if (img_dsc->header.w && img_dsc->header.h) {
        lv_image_set_scale(preview_image_, 256 * width_ / img_dsc->header.w);
    }
    lv_obj_remove_flag(preview_image_, LV_OBJ_FLAG_HIDDEN);
    lv_obj_move_foreground(preview_image_);
    return true;
}`;

const download = `
static bool screen_image_lan_url(const std::string& url)
{
    unsigned a, b, c, d, port;
    if (url.size() > 128 || sscanf(url.c_str(), "http://%3u.%3u.%3u.%3u:%5u", &a, &b, &c, &d, &port) != 5 ||
        a > 255 || b > 255 || c > 255 || d > 255 || !port || port > 65535 ||
        !(a == 10 || (a == 172 && b >= 16 && b <= 31) || (a == 192 && b == 168))) return false;
    char prefix[64];
    int n = snprintf(prefix, sizeof(prefix), "http://%u.%u.%u.%u:%u/screen-image/", a,b,c,d,port);
    return n > 0 && url.size() == size_t(n) + 48 && url.compare(0, n, prefix) == 0 &&
        url.find_first_not_of("0123456789abcdef", n) == std::string::npos;
}

bool stackchan_show_image(const std::string& url, int duration_ms, bool clear)
{
    if (clear) return s_active_stackchan_display && s_active_stackchan_display->SetTimedPreview(nullptr, 0);
    if (!screen_image_lan_url(url)) return false;
    // SCIM, version 1, reserved 0, 320x240, flags 0 (native little-endian RGB565).
    constexpr uint8_t expected[] = {'S','C','I','M',1,0,0x40,1,0xf0,0,0,0};
    constexpr size_t bytes = 320 * 240 * 2;
    auto network = Board::GetInstance().GetNetwork();
    auto http = network ? network->CreateHttp(4) : nullptr;
    if (!http) return false;
    const int64_t deadline = esp_timer_get_time() + 8000000;
    http->SetTimeout(3000);
    if (!http->Open("GET", url)) return false;
    auto receive = [&]() -> std::unique_ptr<LvglImage> {
        auto status = http->GetStatusCode();
        if (!status || *status != 200 || http->GetBodyLength() != sizeof(expected) + bytes) return nullptr;
        auto read_exact = [&](uint8_t* dest, size_t left) {
            while (left) {
                if (esp_timer_get_time() >= deadline) return false;
                auto count = http->Read(reinterpret_cast<char*>(dest), std::min<size_t>(4096, left));
                if (!count || *count <= 0 || size_t(*count) > left) return false;
                dest += *count;
                left -= *count;
            }
            return esp_timer_get_time() < deadline;
        };
        uint8_t header[sizeof(expected)];
        if (!read_exact(header, sizeof(header)) || memcmp(header, expected, sizeof(header))) return nullptr;
        auto data = static_cast<uint8_t*>(heap_caps_malloc(bytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
        if (!data) return nullptr;
        // LvglAllocatedImage owns the pixels, including on a short read. The LCD port swaps only on flush.
        std::unique_ptr<LvglImage> image(new (std::nothrow) LvglAllocatedImage(
            data, bytes, 320, 240, 640, LV_COLOR_FORMAT_RGB565));
        if (!image) { heap_caps_free(data); return nullptr; }
        if (!read_exact(data, bytes)) return nullptr;
        return image;
    };
    auto image = receive();
    http->Close();
    return image && s_active_stackchan_display &&
        s_active_stackchan_display->SetTimedPreview(std::move(image), duration_ms);
}
`;

const tool = `
    mcp_server.AddTool("self.screen.show_image", "Preview a one-use LAN RGB565 frame or clear it.",
        PropertyList({Property("url", kPropertyTypeString, std::string("")),
                      Property("duration_ms", kPropertyTypeInteger, ${STACKCHAN_SCREEN.defaultSec * 1000}),
                      Property("clear", kPropertyTypeBoolean, false)}),
        [](const PropertyList& p) -> ReturnValue {
            return stackchan_show_image(p["url"].value<std::string>(), p["duration_ms"].value<int>(),
                                        p["clear"].value<bool>());
        });
`;

function replace(text, anchor, value) {
  const result = text.replace(anchor, value);
  if (result === text) throw new Error(`Missing screen image patch anchor: ${anchor}`);
  return result;
}

export function patchScreenImageFiles(root) {
  const patches = {
    'board/stackchan_display.h': (text) => replace(text, '    lv_disp_t* GetLvglDisplay();', `$&
    bool SetTimedPreview(std::unique_ptr<LvglImage> image, int duration_ms, bool expiry = false);`)
      .replace('    void CreateIdleMotionModifier();', '$&\n    int64_t preview_deadline_us_ = 0;'),
    'board/stackchan_display.cc': (text) => {
      let source = replace(text, '#include "stackchan_display.h"', `$&
#include <algorithm>
#include <esp_heap_caps.h>
#include <board.h>
#include <display/lvgl_display/lvgl_image.h>`);
      source = replace(source, 'display->SetPreviewImage(nullptr);', 'display->SetTimedPreview(nullptr, 0, true);');
      return replace(source, /void StackChanAvatarDisplay::SetPreviewImage\([^)]*\)\s*\{[\s\S]*?\n\}/, preview) + download;
    },
    'hal_mcp.cpp': (text) => replace(replace(text, 'void Hal::xiaozhi_mcp_init()',
      'bool stackchan_show_image(const std::string&, int, bool);\n$&'), /}\s*$/, `${tool}}\n`),
  };
  return Object.entries(patches).map(([file, patch]) => {
    const target = path.join(root, 'main/hal', file);
    const text = fs.readFileSync(target, 'utf8');
    const changed = !text.includes(marker);
    if (changed) fs.writeFileSync(target, `// ${marker}\n${patch(text.replaceAll('\r\n', '\n'))}`);
    return { target, changed };
  });
}
