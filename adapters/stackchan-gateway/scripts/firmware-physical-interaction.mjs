export const PHYSICAL_EMOTIONS = ['poke_angry', 'fall_cry', 'fall_dizzy'];

// Kept independent of LVGL and the HAL so CI can execute the same C++ on the host.
export const PHYSICAL_STATE = String.raw`
enum class PhysicalEvent { None, ScreenPoke, FallTipped, FallRecovered, HardShake };
enum class FallVisual { None, Cry, Dizzy };

struct PhysicalInteractionState {
    bool tipped = false;
    PhysicalEvent reaction = PhysicalEvent::None;
    FallVisual fall_visual = FallVisual::None;
    uint32_t reaction_started = 0;

    const char* fallEmotionName() const
    {
        if (fall_visual == FallVisual::None) return nullptr;
        return fall_visual == FallVisual::Dizzy ? "fall_dizzy" : "fall_cry";
    }

    PhysicalEvent sample(uint32_t now, const ImuSample& value, bool pick_dizzy)
    {
        const uint32_t age = now - value.millis;
        const float norm2 = value.accel_x * value.accel_x + value.accel_y * value.accel_y
                            + value.accel_z * value.accel_z;
        if (!value.valid || age > 250 || !std::isfinite(norm2) || norm2 < 25.0f || norm2 > 324.0f) {
            qualifying_ = has_sample_ = false;
            return PhysicalEvent::None;
        }
        if (has_sample_ && value.millis == last_sample_) return PhysicalEvent::None;
        if (!has_sample_ || value.millis - last_sample_ > 250) qualifying_ = false;
        has_sample_ = true;
        last_sample_ = value.millis;

        // The CoreS3 display is upright in landscape (+Y up), not lying screen-up (+Z).
        const float cos_tilt = value.accel_y / std::sqrt(norm2);
        const bool threshold = tipped ? cos_tilt > 0.82f : cos_tilt < 0.50f;
        if (!threshold) {
            qualifying_ = false;
        } else if (!qualifying_) {
            qualifying_ = true;
            qualifying_since_ = value.millis;
        } else if (value.millis - qualifying_since_ >= (tipped ? 500 : 450)) {
            qualifying_ = false;
            tipped = !tipped;
            reaction = PhysicalEvent::None;
            if (tipped) chooseFallVisual(pick_dizzy);
            else fall_visual = FallVisual::None;
            return tipped ? PhysicalEvent::FallTipped : PhysicalEvent::FallRecovered;
        }
        return PhysicalEvent::None;
    }

    bool poke(uint32_t now)
    {
        if (tipped || reaction != PhysicalEvent::None || !poke_.accept(now, 5000)) return false;
        reaction = PhysicalEvent::ScreenPoke;
        reaction_started = now;
        return true;
    }

    bool shake(uint32_t now, bool pick_dizzy)
    {
        if (tipped || !shake_.accept(now, 6000)) return false;
        reaction = PhysicalEvent::HardShake;
        reaction_started = now;
        chooseFallVisual(pick_dizzy);
        return true;
    }

    void expire(uint32_t now)
    {
        if (reaction != PhysicalEvent::None && now - reaction_started
                >= (reaction == PhysicalEvent::ScreenPoke ? 3500 : 4000)) {
            reaction = PhysicalEvent::None;
            fall_visual = FallVisual::None;
        }
    }

private:
    void chooseFallVisual(bool pick_dizzy)
    {
        if (streak_ == 2) pick_dizzy = last_visual_ == FallVisual::Cry;
        fall_visual = pick_dizzy ? FallVisual::Dizzy : FallVisual::Cry;
        streak_ = fall_visual == last_visual_ ? streak_ + 1 : 1;
        last_visual_ = fall_visual;
    }

    FallVisual last_visual_ = FallVisual::None;
    int streak_ = 0;
    struct Cooldown {
        bool seen = false;
        uint32_t last = 0;
        bool accept(uint32_t now, uint32_t duration)
        {
            if (seen && now - last < duration) return false;
            last = now;
            seen = true;
            return true;
        }
    };
    bool qualifying_ = false, has_sample_ = false;
    uint32_t qualifying_since_ = 0, last_sample_ = 0;
    Cooldown poke_, shake_;
};
`;

export const PHYSICAL_HELPERS = `${PHYSICAL_STATE}
class PhysicalInteractionModifier : public Modifier {
public:
    explicit PhysicalInteractionModifier(std::function<void(PhysicalEvent)> sync) : sync_(std::move(sync))
    {
        connection_ = GetHAL().onImuMotionEvent.connect([this](ImuMotionEvent event) {
            if (event == ImuMotionEvent::Shake) shake_pending_.store(true);
        });
    }

    ~PhysicalInteractionModifier() override
    {
        GetHAL().onImuMotionEvent.disconnect(connection_);
    }

    void _update(Modifiable&) override
    {
        const uint32_t now = GetHAL().millis();
        if (now - last_poll_ < 100) return;
        last_poll_ = now;
        const bool pick_dizzy = (esp_random() & 1) != 0;
        const auto tip = state.sample(now, GetHAL().getImuSample(), pick_dizzy);
        const bool shake = shake_pending_.exchange(false);
        const auto event = tip != PhysicalEvent::None ? tip
                           : shake && state.shake(now, pick_dizzy) ? PhysicalEvent::HardShake : PhysicalEvent::None;
        state.expire(now);
        sync_(event);
    }

    PhysicalInteractionState state;

private:
    std::function<void(PhysicalEvent)> sync_;
    std::atomic<bool> shake_pending_{false};
    int connection_;
    uint32_t last_poll_ = 0;
};

class FallDizzyMouthModifier : public Modifier {
public:
    void _update(Modifiable& robot) override
    {
        const uint32_t now = GetHAL().millis();
        if (rotation_ && now - last_toggle_ < 600) return;
        last_toggle_ = now;
        rotation_ = rotation_ == -25 ? 25 : -25;
        auto& mouth = robot.avatar().mouth();
        mouth.setRotation(rotation_);
        mouth.setWeight(65);
    }

private:
    uint32_t last_toggle_ = 0;
    int rotation_ = 0;
};

void AnimatePhysicalY(lv_obj_t* object, int from, int to, uint32_t duration, uint32_t delay, bool reverse)
{
    lv_anim_t animation;
    lv_anim_init(&animation);
    lv_anim_set_var(&animation, object);
    lv_anim_set_exec_cb(&animation, [](void* target, int32_t y) { lv_obj_set_y(static_cast<lv_obj_t*>(target), y); });
    lv_anim_set_values(&animation, from, to);
    lv_anim_set_duration(&animation, duration);
    lv_anim_set_delay(&animation, delay);
    lv_anim_set_repeat_count(&animation, LV_ANIM_REPEAT_INFINITE);
    if (reverse) lv_anim_set_reverse_duration(&animation, duration);
    lv_anim_start(&animation);
}
`;

export const PHYSICAL_FIELDS = `
    int physical_modifier_id_ = -1;
    int physical_head_pet_id_ = -1;
    uint32_t last_physical_chat_tick_ = 0;
    uint32_t physical_visual_started_ = 0;
    bool physical_holds_motion_ = false;
    bool PhysicalUiCovered() const;
    bool IsPhysicalEmotion() const;
    void InstallPhysicalInteraction();
    void RemovePhysicalInteraction();
    bool ApplyPhysicalEmotion(const char* emotion);
`;

export const PHYSICAL_DISPLAY_IMPL = String.raw`
bool StackChanAvatarDisplay::PhysicalUiCovered() const
{
#ifdef STACKCHAN_HAS_WEREWOLF_HUD
    if (werewolf_hud_active_) return true;
#endif
    return is_sleeping_ || custom_emotion_ == "game_eat_menu";
}

bool StackChanAvatarDisplay::IsPhysicalEmotion() const
{
    return ${PHYSICAL_EMOTIONS.map((name) => `custom_emotion_ == "${name}"`).join(' || ')};
}

void StackChanAvatarDisplay::InstallPhysicalInteraction()
{
    auto& stackchan = GetStackChan();
    physical_head_pet_id_ = stackchan.addModifier(std::make_unique<HeadPetModifier>(3000, [this]() {
        return IsPhysicalEmotion() || physical_holds_motion_;
    }));
    physical_modifier_id_ = stackchan.addModifier(std::make_unique<PhysicalInteractionModifier>([this](PhysicalEvent event) {
        auto& robot = GetStackChan();
        auto& motion = robot.motion();
        auto* interaction = static_cast<PhysicalInteractionModifier*>(robot.getModifier(physical_modifier_id_));
        const auto& state = interaction->state;
        if (event == PhysicalEvent::FallTipped) {
            physical_holds_motion_ = true;
            motion.yawServo().setPhysicalHold(true);
            motion.pitchServo().setPhysicalHold(true);
        } else if (event == PhysicalEvent::FallRecovered) {
            physical_holds_motion_ = false;
            motion.yawServo().setPhysicalHold(false);
            motion.pitchServo().setPhysicalHold(false);
        }
        const char* fall_emotion = state.fallEmotionName();
        if (IsPhysicalEmotion()) {
            const uint32_t duration = custom_emotion_ == "poke_angry" ? 3500 : 4000;
            const bool expired = !state.tipped && GetHAL().millis() - physical_visual_started_ >= duration;
            if (expired || event == PhysicalEvent::FallRecovered || PhysicalUiCovered()) StopCustomEmotionVisuals();
        }
        if (fall_emotion && !PhysicalUiCovered() && (event != PhysicalEvent::None
                || (hal_bridge::is_xiaozhi_idle() && custom_emotion_.empty()))) {
            SetEmotion(fall_emotion);
            // Restoring a covered shake must not restart its four-second timer.
            if (state.reaction == PhysicalEvent::HardShake) physical_visual_started_ = state.reaction_started;
        }
        switch (event) {
            case PhysicalEvent::FallTipped: Application::GetInstance().SendStackChanDeviceEvent("fall_tipped", fall_emotion); break;
            case PhysicalEvent::FallRecovered: Application::GetInstance().SendStackChanDeviceEvent("fall_recovered"); break;
            case PhysicalEvent::HardShake: Application::GetInstance().SendStackChanDeviceEvent("hard_shake", fall_emotion); break;
            default: break;
        }
    }));

    auto* panel = static_cast<DefaultAvatar&>(stackchan.avatar()).getPanel()->get();
    lv_obj_add_flag(panel, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_add_event_cb(panel, [](lv_event_t* event) {
        auto* self = static_cast<StackChanAvatarDisplay*>(lv_event_get_user_data(event));
        if (self->PhysicalUiCovered() || self->physical_holds_motion_ || self->IsPhysicalEmotion()) return;
        auto& robot = GetStackChan();
        auto& state = static_cast<PhysicalInteractionModifier*>(robot.getModifier(self->physical_modifier_id_))->state;
        if (!hal_bridge::is_xiaozhi_idle() || self->speaking_modifier_id_ >= 0
                || !self->custom_emotion_.empty() || robot.avatar().isModifyLocked()) return;
        if (state.poke(GetHAL().millis())) {
            self->SetEmotion("poke_angry");
            Application::GetInstance().SendStackChanDeviceEvent("screen_poke");
        }
    }, LV_EVENT_SHORT_CLICKED, this);
    lv_obj_add_event_cb(panel, [](lv_event_t* event) {
        auto* self = static_cast<StackChanAvatarDisplay*>(lv_event_get_user_data(event));
        const uint32_t now = GetHAL().millis();
        if (self->PhysicalUiCovered() || self->physical_holds_motion_ || !hal_bridge::is_xiaozhi_ready()
                || (self->last_physical_chat_tick_ && now - self->last_physical_chat_tick_ < 2000)) return;
        self->last_physical_chat_tick_ = now;
        hal_bridge::toggle_xiaozhi_chat_state();
    }, LV_EVENT_LONG_PRESSED, this);
}

void StackChanAvatarDisplay::RemovePhysicalInteraction()
{
    auto& robot = GetStackChan();
    if (physical_head_pet_id_ >= 0) robot.removeModifier(physical_head_pet_id_);
    if (physical_modifier_id_ >= 0) robot.removeModifier(physical_modifier_id_);
    if (physical_holds_motion_) {
        robot.motion().yawServo().setPhysicalHold(false);
        robot.motion().pitchServo().setPhysicalHold(false);
        physical_holds_motion_ = false;
    }
}

bool StackChanAvatarDisplay::ApplyPhysicalEmotion(const char* emotion)
{
    const bool angry = strcmp(emotion, "poke_angry") == 0;
    const bool dizzy = strcmp(emotion, "fall_dizzy") == 0;
    if (!angry && !dizzy && strcmp(emotion, "fall_cry") != 0) return false;
    if (PhysicalUiCovered()) return true;

    auto& robot = GetStackChan();
    auto& avatar = static_cast<DefaultAvatar&>(robot.avatar());
    auto* overlay = custom_overlay_ = CreateCustomOverlay(avatar.getPanel()->get());
    custom_emotion_ = emotion;
    physical_visual_started_ = GetHAL().millis();
    photo_owns_modify_lock_ = !avatar.isModifyLocked();
    avatar.setModifyLock(true);
    thinking_bubble_active_ = true;
    if (dizzy) {
        avatar.leftEye().setVisible(false);
        avatar.rightEye().setVisible(false);
        custom_decorator_ids_.push_back(avatar.addDecorator(std::make_unique<DizzyDecorator>(overlay, 0, 300)));
        custom_decorator_ids_.push_back(avatar.addDecorator(std::make_unique<ShyDecorator>(overlay, 0)));
        game_modifier_id_ = robot.addModifier(std::make_unique<FallDizzyMouthModifier>());
        avatar.setSpeech("头好晕呀…");
        return true;
    }
    avatar.setEmotion(angry ? Emotion::Angry : Emotion::Sad);
    avatar.setSpeech(angry ? "哼！别弹我！" : "呜呜呜…");
    if (angry) {
        custom_decorator_ids_.push_back(avatar.addDecorator(std::make_unique<AngryDecorator>(overlay, 0, 360)));
        for (int x : {-70, 70}) {
            auto* brow = PoseShape(overlay, x, -47, 28, 4, 2, 0xFB716C, x < 0 ? 190 : -190);
            AnimatePhysicalY(brow, -47, -50, 125, 0, true);
        }
    } else {
        for (int x : {-70, 70}) {
            for (int row = 0; row < 2; ++row) {
                auto* drop = PoseShape(overlay, x + row * 8, 6, 8, 15, 5, 0x54BFFF);
                PoseShape(drop, -1, -2, 3, 5, 2, 0xF5FCFF);
                AnimatePhysicalY(drop, 6, 46, 620, row * 290, false);
            }
        }
        avatar.mouth().setVisible(false);
        auto* mouth = PoseShape(overlay, 0, 30, 25, 12, 8, 0xB97591);
        AnimatePhysicalY(mouth, 28, 32, 140, 0, true);
    }
    return true;
}
`;
