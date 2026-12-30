#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DUAL_MIC_DOA_MARKER = 'STACKCHAN_DUAL_MIC_DOA_PATCHED';

function replaceOnce(src, needle, repl, label) {
  if (!src.includes(needle)) {
    throw new Error(`Expected anchor not found (${label}): ${needle}`);
  }
  return src.replace(needle, repl);
}

function ensureIncludes(src, anchor, includes, label) {
  const missing = includes.filter((inc) => !src.includes(inc));
  if (missing.length === 0) return src;
  return replaceOnce(src, anchor, `${anchor}\n${missing.join('\n')}`, label);
}

/**
 * Patch `cores3_audio_codec.h` to declare CoreS3DoaStatus, TDM scratch buffer,
 * and thread-safe static DOA accessors/callbacks.
 */
export function patchCoreS3AudioCodecHeaderSource(source) {
  let text = String(source || '').replace(/\r\n/g, '\n');
  if (!text.includes('class CoreS3AudioCodec')) {
    throw new Error('Unexpected cores3_audio_codec.h: missing class CoreS3AudioCodec.');
  }
  if (text.includes(DUAL_MIC_DOA_MARKER)) return { changed: false, source: text };

  text = ensureIncludes(
    text,
    '#include "audio_codec.h"',
    ['#include <cstdint>', '#include <functional>', '#include <vector>'],
    'cores3_audio_codec.h includes',
  );

  const structDecl = `/* ${DUAL_MIC_DOA_MARKER} */
struct CoreS3DoaStatus {
    bool enabled = true;
    bool invert = false;
    int cooldown_ms = 2000;
    int yaw_deg = 0;
    float lag_samples = 0.0f;
    float ild_db = 0.0f;
    float ncc = 0.0f;
    int mic1_rms = 0;
    int mic2_rms = 0;
    int noise_floor = 0;
    uint32_t updates = 0;
    uint32_t turns = 0;
};

class CoreS3AudioCodec : public AudioCodec {`;
  text = replaceOnce(text, 'class CoreS3AudioCodec : public AudioCodec {', structDecl, 'CoreS3AudioCodec class decl');

  text = replaceOnce(
    text,
    '    esp_codec_dev_handle_t input_dev_ = nullptr;',
    `    esp_codec_dev_handle_t input_dev_ = nullptr;
    std::vector<int16_t> tdm_scratch_;
    bool dual_mic_doa_hw_ = false;`,
    'input_dev_ member',
  );

  text = replaceOnce(
    text,
    '    virtual void EnableOutput(bool enable) override;',
    `    virtual void EnableOutput(bool enable) override;

    static CoreS3DoaStatus GetDoaStatus();
    static void SetDoaConfig(bool enabled, bool invert, int cooldown_ms);
    static void NotifyManualHeadMove();
    static void SetDoaTurnCallback(std::function<void(int)> callback);`,
    'EnableOutput decl',
  );

  return { changed: true, source: text };
}

/**
 * Patch `cores3_audio_codec.cc` to capture ES7210 TDM Slot 2 (physical MIC2)
 * alongside Slot 0 (MIC1) and Slot 1 (MIC3/AEC Ref), run a zero-allocation
 * 7-lag TDOA + ILD coarse DOA estimator with speaker echo guard, and still
 * deliver the exact upstream 2-channel `[MIC1, REF]` buffer to AudioService.
 */
export function patchCoreS3AudioCodecSource(source) {
  let text = String(source || '').replace(/\r\n/g, '\n');
  if (!text.includes('CoreS3AudioCodec::EnableInput')) {
    throw new Error('Unexpected cores3_audio_codec.cc: missing CoreS3AudioCodec::EnableInput.');
  }
  if (text.includes(DUAL_MIC_DOA_MARKER)) return { changed: false, source: text };

  text = ensureIncludes(
    text,
    '#include "cores3_audio_codec.h"',
    ['#include <atomic>', '#include <cmath>', '#include <esp_timer.h>', '#include <mutex>'],
    'cores3_audio_codec.cc includes',
  );

  const doaEngineBlock = `
/* ${DUAL_MIC_DOA_MARKER} */
namespace {

constexpr int kDoaMaxLag = 3;
constexpr int kDoaLagCount = kDoaMaxLag * 2 + 1;
constexpr int kDoaWindowFrames = 2880; // ~120 ms at 24 kHz
constexpr float kDoaHpfAlpha = 0.925f; // ~309 Hz phase-matched 1st-order HPF at 24 kHz
constexpr int kDoaMinSpeechRms = 600;
constexpr double kDoaMinSnrRatio = 2.5; // ~8 dB above adaptive noise floor
constexpr int kDoaMaxRefPeak = 2500;
constexpr float kDoaMinNcc = 0.45f;
constexpr int kDoaDeadzoneDeg = 12;
constexpr int kDoaMinDeltaDeg = 14;
constexpr int kDoaRequiredStreak = 2; // 2 consecutive ~120 ms windows (~240 ms)
constexpr int kDoaMaxStreakSpreadDeg = 18;
constexpr int64_t kDoaManualPauseMs = 1500;
constexpr int64_t kDoaSpeakerTailMs = 250;

std::atomic<int64_t> s_last_audio_write_ms{0};

struct DualMicDoaState {
    std::mutex mutex;
    CoreS3DoaStatus status;
    std::function<void(int)> turn_cb;
    int64_t last_turn_ms = 0;
    int64_t manual_pause_until_ms = 0;
    int last_turned_yaw = 0;
    int streak_count = 0;
    int streak_yaw = 0;
    double noise_floor_rms = 200.0;
    float hpf_prev_x_l = 0.0f;
    float hpf_prev_y_l = 0.0f;
    float hpf_prev_x_r = 0.0f;
    float hpf_prev_y_r = 0.0f;
    int win_frames = 0;
    double sum_l2 = 0.0;
    double sum_r2 = 0.0;
    double corr[kDoaLagCount] = {0.0};
    float hist_l[kDoaLagCount] = {0.0f};
    float hist_r[kDoaLagCount] = {0.0f};
    int hist_pos = 0;
    int hist_filled = 0;
};

DualMicDoaState& GetDoaState() {
    static DualMicDoaState state;
    return state;
}

void ResetDoaWindow(DualMicDoaState& st, bool reset_streak = false) {
    st.win_frames = 0;
    st.sum_l2 = 0.0;
    st.sum_r2 = 0.0;
    for (int i = 0; i < kDoaLagCount; ++i) st.corr[i] = 0.0;
    if (reset_streak) {
        st.streak_count = 0;
        st.hist_filled = 0;
    }
}

void FeedDualMicDoa(const int16_t* raw, int frames, int hw_channels, bool has_ref, bool speaker_active) {
    if (!raw || frames <= 0 || hw_channels < 2) return;
    auto& st = GetDoaState();
    bool enabled = true;
    {
        std::lock_guard<std::mutex> lock(st.mutex);
        enabled = st.status.enabled;
    }
    if (!enabled) return;
    if (speaker_active) {
        ResetDoaWindow(st, true);
        return;
    }

    const int mic2_offset = has_ref ? 2 : 1;
    int ref_peak = 0;
    for (int i = 0; i < frames; ++i) {
        const int base = i * hw_channels;
        const float raw_l = static_cast<float>(raw[base]);
        const float raw_r = static_cast<float>(raw[base + mic2_offset]);
        if (has_ref) {
            const int av = raw[base + 1] < 0 ? -static_cast<int>(raw[base + 1]) : static_cast<int>(raw[base + 1]);
            if (av > ref_peak) ref_peak = av;
        }
        // Identical linear HPF on both mics removes DC/fan/AC low-frequency rumble without distorting TDOA phase.
        const float l = kDoaHpfAlpha * (st.hpf_prev_y_l + raw_l - st.hpf_prev_x_l);
        const float r = kDoaHpfAlpha * (st.hpf_prev_y_r + raw_r - st.hpf_prev_x_r);
        st.hpf_prev_x_l = raw_l;
        st.hpf_prev_y_l = l;
        st.hpf_prev_x_r = raw_r;
        st.hpf_prev_y_r = r;

        st.hist_l[st.hist_pos] = l;
        st.hist_r[st.hist_pos] = r;
        st.hist_pos = (st.hist_pos + 1) % kDoaLagCount;
        if (st.hist_filled < kDoaLagCount) {
            st.hist_filled += 1;
            continue;
        }
        const int center_idx = (st.hist_pos + kDoaMaxLag) % kDoaLagCount;
        const double lc = static_cast<double>(st.hist_l[center_idx]);
        const double rc = static_cast<double>(st.hist_r[center_idx]);
        st.sum_l2 += lc * lc;
        st.sum_r2 += rc * rc;
        for (int lag = -kDoaMaxLag; lag <= kDoaMaxLag; ++lag) {
            const int r_idx = (center_idx + lag + kDoaLagCount) % kDoaLagCount;
            st.corr[lag + kDoaMaxLag] += lc * static_cast<double>(st.hist_r[r_idx]);
        }
        st.win_frames += 1;
    }

    if (has_ref && ref_peak > kDoaMaxRefPeak) {
        ResetDoaWindow(st, true);
        return;
    }
    if (st.win_frames < kDoaWindowFrames) return;

    const double inv_n = 1.0 / static_cast<double>(st.win_frames);
    const double rms_l = std::sqrt(st.sum_l2 * inv_n);
    const double rms_r = std::sqrt(st.sum_r2 * inv_n);
    const double avg_rms = 0.5 * (rms_l + rms_r);
    const double denom = std::sqrt(st.sum_l2 * st.sum_r2) + 1e-6;
    int best_idx = kDoaMaxLag;
    double best_val = st.corr[kDoaMaxLag];
    for (int i = 0; i < kDoaLagCount; ++i) {
        if (st.corr[i] > best_val) {
            best_val = st.corr[i];
            best_idx = i;
        }
    }
    const float ncc = static_cast<float>(best_val / denom);
    float tau_hat = static_cast<float>(best_idx - kDoaMaxLag);
    if (best_idx > 0 && best_idx < kDoaLagCount - 1) {
        const double y0 = st.corr[best_idx - 1];
        const double y1 = st.corr[best_idx];
        const double y2 = st.corr[best_idx + 1];
        const double d = (y0 - 2.0 * y1 + y2);
        if (std::fabs(d) > 1e-6) {
            const double delta = std::max(-0.5, std::min(0.5, 0.5 * (y0 - y2) / d));
            tau_hat += static_cast<float>(delta);
        }
    }
    const float ild_db = static_cast<float>(10.0 * std::log10((st.sum_l2 + 1.0) / (st.sum_r2 + 1.0)));
    ResetDoaWindow(st, false);

    // Track ambient noise floor slowly upward, faster downward, so steady TV/AC noise raises the gate.
    const double dynamic_min_rms = std::max(static_cast<double>(kDoaMinSpeechRms), st.noise_floor_rms * kDoaMinSnrRatio);
    if (avg_rms < st.noise_floor_rms) {
        st.noise_floor_rms = 0.85 * st.noise_floor_rms + 0.15 * avg_rms;
    } else if (avg_rms < dynamic_min_rms) {
        st.noise_floor_rms = 0.97 * st.noise_floor_rms + 0.03 * avg_rms;
    }
    st.noise_floor_rms = std::max(80.0, std::min(2000.0, st.noise_floor_rms));

    if (rms_l < dynamic_min_rms || rms_r < dynamic_min_rms || ncc < kDoaMinNcc) {
        st.streak_count = 0;
        std::lock_guard<std::mutex> lock(st.mutex);
        st.status.noise_floor = static_cast<int>(st.noise_floor_rms);
        return;
    }

    // Fuse TDOA (24kHz, ~38mm mic spacing -> max ~2.66 samples) and ILD into [-45, +45] deg.
    const float tdoa_deg = (tau_hat / 2.66f) * 45.0f;
    const float ild_deg = std::max(-45.0f, std::min(45.0f, -ild_db * 4.0f));
    float fused = 0.7f * tdoa_deg + 0.3f * ild_deg;

    std::function<void(int)> cb_copy;
    int emit_yaw = 0;
    bool should_turn = false;
    const int64_t now_ms = esp_timer_get_time() / 1000;
    {
        std::lock_guard<std::mutex> lock(st.mutex);
        if (st.status.invert) fused = -fused;
        int target_yaw = static_cast<int>(std::lround(std::max(-45.0f, std::min(45.0f, fused))));
        if (target_yaw > -kDoaDeadzoneDeg && target_yaw < kDoaDeadzoneDeg) target_yaw = 0;
        st.status.yaw_deg = target_yaw;
        st.status.lag_samples = tau_hat;
        st.status.ild_db = ild_db;
        st.status.ncc = ncc;
        st.status.mic1_rms = static_cast<int>(rms_l);
        st.status.mic2_rms = static_cast<int>(rms_r);
        st.status.noise_floor = static_cast<int>(st.noise_floor_rms);
        st.status.updates += 1;

        if (st.streak_count > 0 && std::abs(target_yaw - st.streak_yaw) <= kDoaMaxStreakSpreadDeg) {
            st.streak_count += 1;
            st.streak_yaw = (st.streak_yaw + target_yaw) / 2;
        } else {
            st.streak_count = 1;
            st.streak_yaw = target_yaw;
        }
        int smooth_yaw = st.streak_yaw;
        if (smooth_yaw > -kDoaDeadzoneDeg && smooth_yaw < kDoaDeadzoneDeg) smooth_yaw = 0;

        if (st.status.enabled && st.turn_cb
            && st.streak_count >= kDoaRequiredStreak
            && now_ms >= st.manual_pause_until_ms
            && (now_ms - st.last_turn_ms) >= st.status.cooldown_ms
            && std::abs(smooth_yaw - st.last_turned_yaw) >= kDoaMinDeltaDeg) {
            st.last_turn_ms = now_ms;
            st.last_turned_yaw = smooth_yaw;
            st.streak_count = 0;
            st.status.turns += 1;
            emit_yaw = smooth_yaw;
            cb_copy = st.turn_cb;
            should_turn = true;
        }
    }
    if (should_turn && cb_copy) {
        cb_copy(emit_yaw);
    }
}

}  // namespace

CoreS3DoaStatus CoreS3AudioCodec::GetDoaStatus() {
    auto& st = GetDoaState();
    std::lock_guard<std::mutex> lock(st.mutex);
    return st.status;
}

void CoreS3AudioCodec::SetDoaConfig(bool enabled, bool invert, int cooldown_ms) {
    auto& st = GetDoaState();
    std::lock_guard<std::mutex> lock(st.mutex);
    st.status.enabled = enabled;
    st.status.invert = invert;
    if (cooldown_ms >= 300 && cooldown_ms <= 30000) {
        st.status.cooldown_ms = cooldown_ms;
    }
}

void CoreS3AudioCodec::NotifyManualHeadMove() {
    auto& st = GetDoaState();
    std::lock_guard<std::mutex> lock(st.mutex);
    st.manual_pause_until_ms = (esp_timer_get_time() / 1000) + kDoaManualPauseMs;
}

void CoreS3AudioCodec::SetDoaTurnCallback(std::function<void(int)> callback) {
    auto& st = GetDoaState();
    std::lock_guard<std::mutex> lock(st.mutex);
    st.turn_cb = std::move(callback);
}
`;

  text = replaceOnce(
    text,
    '#define TAG "CoreS3AudioCodec"',
    `#define TAG "CoreS3AudioCodec"\n${doaEngineBlock}`,
    'TAG macro in cores3_audio_codec.cc',
  );

  const enableNeedle = `        if (input_reference_) {
            fs.channel_mask |= ESP_CODEC_DEV_MAKE_CHANNEL_MASK(1);
        }
        ESP_ERROR_CHECK(esp_codec_dev_open(input_dev_, &fs));
        ESP_ERROR_CHECK(esp_codec_dev_set_in_channel_gain(input_dev_, ESP_CODEC_DEV_MAKE_CHANNEL_MASK(0), input_gain_));`;
  const enableRepl = `        if (input_reference_) {
            fs.channel_mask |= ESP_CODEC_DEV_MAKE_CHANNEL_MASK(1);
        }
        // Enable ES7210 TDM Slot 2 (physical MIC2) for dual-mic DOA while keeping input_channels_ unchanged.
        fs.channel_mask |= ESP_CODEC_DEV_MAKE_CHANNEL_MASK(2);
        dual_mic_doa_hw_ = true;
        ESP_ERROR_CHECK(esp_codec_dev_open(input_dev_, &fs));
        // Physical MIC1 (bit 0) and MIC2 (bit 1) share identical analog gain; MIC3/REF (bit 2) stays untouched.
        ESP_ERROR_CHECK(esp_codec_dev_set_in_channel_gain(
            input_dev_, ESP_CODEC_DEV_MAKE_CHANNEL_MASK(0) | ESP_CODEC_DEV_MAKE_CHANNEL_MASK(1), input_gain_));`;
  text = replaceOnce(text, enableNeedle, enableRepl, 'CoreS3AudioCodec::EnableInput');

  const readNeedle = `int CoreS3AudioCodec::Read(int16_t* dest, int samples) {
    if (!input_enabled_ || samples <= 0) {
        return 0;
    }
    const int result = esp_codec_dev_read(input_dev_, dest, samples * sizeof(*dest));
    if (result != ESP_CODEC_DEV_OK) {
        ESP_ERROR_CHECK_WITHOUT_ABORT(result);
        return 0;
    }
    return samples;
}`;
  const readRepl = `int CoreS3AudioCodec::Read(int16_t* dest, int samples) {
    if (!input_enabled_ || samples <= 0) {
        return 0;
    }
    if (dual_mic_doa_hw_ && input_channels_ > 0 && (samples % input_channels_) == 0) {
        const int frames = samples / input_channels_;
        const int hw_channels = input_reference_ ? 3 : 2;
        const size_t needed = static_cast<size_t>(frames) * static_cast<size_t>(hw_channels);
        if (tdm_scratch_.size() < needed) {
            tdm_scratch_.resize(needed);
        }
        const int result = esp_codec_dev_read(input_dev_, tdm_scratch_.data(), needed * sizeof(int16_t));
        if (result != ESP_CODEC_DEV_OK) {
            ESP_ERROR_CHECK_WITHOUT_ABORT(result);
            return 0;
        }
        if (input_reference_) {
            for (int i = 0; i < frames; ++i) {
                dest[i * 2] = tdm_scratch_[i * 3];
                dest[i * 2 + 1] = tdm_scratch_[i * 3 + 1];
            }
        } else {
            for (int i = 0; i < frames; ++i) {
                dest[i] = tdm_scratch_[i * 2];
            }
        }
        const int64_t now_ms = esp_timer_get_time() / 1000;
        const bool speaker_active = (now_ms - s_last_audio_write_ms.load(std::memory_order_relaxed)) < kDoaSpeakerTailMs;
        FeedDualMicDoa(tdm_scratch_.data(), frames, hw_channels, input_reference_, speaker_active);
        return samples;
    }
    const int result = esp_codec_dev_read(input_dev_, dest, samples * sizeof(*dest));
    if (result != ESP_CODEC_DEV_OK) {
        ESP_ERROR_CHECK_WITHOUT_ABORT(result);
        return 0;
    }
    return samples;
}`;
  text = replaceOnce(text, readNeedle, readRepl, 'CoreS3AudioCodec::Read');

  text = replaceOnce(
    text,
    'int CoreS3AudioCodec::Write(const int16_t* data, int samples) {\n    if (!output_enabled_ || samples <= 0)\n        return 0;',
    `int CoreS3AudioCodec::Write(const int16_t* data, int samples) {
    if (!output_enabled_ || samples <= 0)
        return 0;
    s_last_audio_write_ms.store(esp_timer_get_time() / 1000, std::memory_order_relaxed);`,
    'CoreS3AudioCodec::Write',
  );

  return { changed: true, source: text };
}

/**
 * Patch `main/hal/hal_mcp.cpp` to:
 * 1. Register the safe LVGL/Application DOA turn callback (only moves yaw when kDeviceStateListening).
 * 2. Pause DOA briefly when `self.robot.set_head_angles` moves yaw explicitly.
 * 3. Expose `self.robot.get_doa_status` and `self.robot.set_doa_tracking` MCP tools.
 */
export function patchHalMcpDualMicDoaSource(source) {
  let text = String(source || '').replace(/\r\n/g, '\n');
  if (!text.includes('self.robot.set_head_angles')) {
    throw new Error('Unexpected hal_mcp.cpp: missing self.robot.set_head_angles.');
  }
  if (text.includes(DUAL_MIC_DOA_MARKER)) return { changed: false, source: text };

  text = ensureIncludes(
    text,
    '#include <mcp_server.h>',
    ['#include "application.h"', '#include "cores3_audio_codec.h"'],
    'hal_mcp.cpp includes',
  );

  text = replaceOnce(
    text,
    '                           if (yaw != -9999) {\n                               motion.yawServo().moveWithSpeed(yaw * 10, speed);\n                           }',
    `                           if (yaw != -9999) {
                               if (yaw != 0) CoreS3AudioCodec::NotifyManualHeadMove();
                               motion.yawServo().moveWithSpeed(yaw * 10, speed);
                           }`,
    'set_head_angles manual yaw guard',
  );

  const mcpToolsBlock = `                           return true;
                       });

    /* ${DUAL_MIC_DOA_MARKER} */
    CoreS3AudioCodec::SetDoaTurnCallback([this](int target_yaw) {
        Application::GetInstance().Schedule([this, target_yaw]() {
            if (Application::GetInstance().GetDeviceState() != kDeviceStateListening) {
                return;
            }
            LvglLockGuard lock;
            GetStackChan().motion().yawServo().moveWithSpeed(target_yaw * 10, 180);
        });
    });

    mclog::tagInfo(_tag, "add robot.get_doa_status tool");
    mcp_server.AddTool("self.robot.get_doa_status",
                       "Returns live dual-mic DOA telemetry (enabled, invert, yaw, lag, ild_db, ncc, mic1_rms, mic2_rms, updates).",
                       std::vector<Property>{}, [](const PropertyList& properties) -> ReturnValue {
                           (void)properties;
                           const auto st = CoreS3AudioCodec::GetDoaStatus();
                           return fmt::format(
                               R"({{"enabled":{},"invert":{},"cooldown_ms":{},"yaw":{},"lag":{:.2f},"ild_db":{:.1f},"ncc":{:.2f},"mic1_rms":{},"mic2_rms":{},"noise_floor":{},"updates":{},"turns":{}}})",
                               st.enabled ? "true" : "false", st.invert ? "true" : "false", st.cooldown_ms,
                               st.yaw_deg, st.lag_samples, st.ild_db, st.ncc, st.mic1_rms, st.mic2_rms, st.noise_floor, st.updates, st.turns);
                       });

    mclog::tagInfo(_tag, "add robot.set_doa_tracking tool");
    mcp_server.AddTool("self.robot.set_doa_tracking",
                       "Enable/disable or calibrate dual-mic coarse sound-direction head tracking.",
                       PropertyList({Property("enabled", kPropertyTypeBoolean, true),
                                     Property("invert", kPropertyTypeBoolean, false),
                                     Property("cooldown_ms", kPropertyTypeInteger, 2000, 300, 30000)}),
                       [](const PropertyList& properties) -> ReturnValue {
                           const bool enabled = properties["enabled"].value<bool>();
                           const bool invert = properties["invert"].value<bool>();
                           const int cooldown_ms = properties["cooldown_ms"].value<int>();
                           CoreS3AudioCodec::SetDoaConfig(enabled, invert, cooldown_ms);
                           return true;
                       });`;

  text = replaceOnce(
    text,
    `                           return true;
                       });

    mclog::tagInfo(_tag, "add robot.set_led_color tool");`,
    `${mcpToolsBlock}

    mclog::tagInfo(_tag, "add robot.set_led_color tool");`,
    'hal_mcp.cpp DOA tools injection',
  );

  return { changed: true, source: text };
}

export function patchFirmwareDualMicDoa(firmwareDir) {
  const fw = path.resolve(firmwareDir);
  const targets = [
    {
      rel: path.join('xiaozhi-esp32', 'main', 'boards', 'm5stack', 'core-s3', 'cores3_audio_codec.h'),
      fn: patchCoreS3AudioCodecHeaderSource,
    },
    {
      rel: path.join('xiaozhi-esp32', 'main', 'boards', 'm5stack', 'core-s3', 'cores3_audio_codec.cc'),
      fn: patchCoreS3AudioCodecSource,
    },
    {
      rel: path.join('main', 'hal', 'hal_mcp.cpp'),
      fn: patchHalMcpDualMicDoaSource,
    },
  ];
  const results = [];
  for (const t of targets) {
    const abs = path.join(fw, t.rel);
    if (!fs.existsSync(abs)) throw new Error(`File not found: ${abs}`);
    const raw = fs.readFileSync(abs, 'utf8');
    const res = t.fn(raw);
    if (res.changed) fs.writeFileSync(abs, res.source, 'utf8');
    results.push({ target: abs, changed: res.changed });
  }
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2] || '.';
  const results = patchFirmwareDualMicDoa(dir);
  for (const r of results) {
    console.log(`[patch-firmware-dual-mic-doa] ${r.changed ? 'patched' : 'already patched'}: ${r.target}`);
  }
}
