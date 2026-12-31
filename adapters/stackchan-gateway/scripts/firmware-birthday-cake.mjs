export const BIRTHDAY_EMOTIONS = ['birthday_cake_lit', 'birthday_cake_confetti'];

export const BIRTHDAY_HELPERS = `
void BirthdayTier(lv_obj_t* overlay, int y, int width, uint32_t sponge)
{
    PoseShape(overlay, 0, y, width, 46, 10, sponge);
    PoseShape(overlay, 0, y + 14, width, 5, 2, 0xF29D83);
    PoseShape(overlay, 0, y - 19, width + 4, 13, 6, 0xFFF4D9);
    for (int x = 12 - width / 2; x < width / 2; x += 24) {
        PoseShape(overlay, x, y - 14, 19, 14, 7, 0xFFF4D9);
        PoseShape(overlay, x, y - 25, 11, 10, 5, 0xEA526B);
    }
}

class BirthdayCakeModifier : public Modifier {
public:
    BirthdayCakeModifier(lv_obj_t* overlay, lv_obj_t* badge) : badge_(badge), started_(GetHAL().millis())
    {
        constexpr uint32_t colors[] = {0xFFC64B, 0x6BDECD, 0xFF7898, 0xA798FF, 0x76C6FF};
        PoseShape(overlay, 0, 89, 320, 62, 0, 0xAA6445);
        for (int y : {63, 84, 106}) {
            PoseShape(overlay, 0, y, 320, 3, 0, 0x824930);
            PoseShape(overlay, -108, y + 8, 76, 2, 1, 0xD9905D);
            PoseShape(overlay, 98, y + 12, 91, 2, 1, 0xD9905D);
        }
        PoseShape(overlay, 0, 80, 208, 15, 8, 0x73B8BE);
        PoseShape(overlay, 0, 75, 216, 10, 5, 0xD3FFFA);
        BirthdayTier(overlay, 50, 168, 0xFFB793);
        BirthdayTier(overlay, 7, 120, 0xFFD17A);
        for (int i = 0; i < 3; ++i) {
            const int x = (i - 1) * 36;
            PoseShape(overlay, x, -34, 10, 32, 3, colors[i + 1]);
            for (int y : {-42, -32, -22}) PoseShape(overlay, x, y, 10, 3, 1, 0xFFF4D9, -220);
            PoseShape(overlay, x, -52, 3, 6, 1, 0x97574C);
            if (badge_) {
                auto* flame = wisps_[i] = GameGroup(overlay, 20, 24, x, -66);
                PoseShape(flame, 0, 3, 15, 16, 8, 0xFF842E);
                PoseShape(flame, 0, -3, 12, 12, 3, 0xFF842E, 450);
                PoseShape(flame, 0, 5, 7, 10, 4, 0xFFF18C);
            } else {
                auto* smoke = wisps_[i] = GameGroup(overlay, 18, 24, x, -66);
                static constexpr lv_point_precise_t curl[] = {{6, 18}, {10, 13}, {4, 7}, {8, 1}};
                PoseLine(smoke, curl, 0, 0, 3, 0xFFFFFF);
            }
        }
        if (badge_) return;
        static constexpr lv_point_precise_t eye[] = {{0, 7}, {4, 2}, {9, 0}, {14, 2}, {18, 7}};
        static constexpr lv_point_precise_t smile[] = {{0, 0}, {5, 4}, {11, 4}, {16, 0}};
        for (int x : {-29, 29}) PoseLine(overlay, eye, x, 48, 4, 0x662D3A);
        PoseLine(overlay, smile, 0, 53, 3, 0x662D3A);
        for (int i = 0; i < kCount; ++i) {
            auto* particle = particles_[i] = GameGroup(overlay, 20, 20);
            if (i % 3 == 0) PoseSparkle(particle, 0, 0, 15, colors[i % 5]);
            else PoseShape(particle, 0, 0, 5, 13, 2, colors[i % 5], i % 2 ? 340 : -340);
            lv_obj_add_flag(particle, LV_OBJ_FLAG_HIDDEN);
        }
    }

    void _update(Modifiable&) override
    {
        const uint32_t elapsed = GetHAL().millis() - started_;
        for (int i = 0; i < 3; ++i) {
            const int x = (i - 1) * 36;
            const float wave = std::sin(elapsed * 0.013f + i * 2.1f);
            if (badge_) {
                lv_obj_set_pos(wisps_[i], x + int(3 * wave), -66 + int(2 * wave));
            } else if (elapsed < 2000) {
                const int rise = int(elapsed) * 100 / (1600 + 150 * i);
                lv_obj_set_pos(wisps_[i], x + int(5 * wave), -66 - rise * 34 / 100);
                lv_obj_set_style_opa(wisps_[i], rise < 100 ? 200 - 2 * rise : 0, 0);
            } else {
                lv_obj_add_flag(wisps_[i], LV_OBJ_FLAG_HIDDEN);
            }
        }
        if (badge_) {
            if (elapsed >= 1500) {
                lv_obj_remove_flag(badge_, LV_OBJ_FLAG_HIDDEN);
                const int pulse = 218 + int(36 * std::sin((elapsed - 1500) * 0.006f));
                lv_obj_set_style_opa(badge_, elapsed < 1750 ? pulse * (elapsed - 1500) / 250 : pulse, 0);
            }
            return;
        }
        for (int i = 0; i < kCount; ++i) {
            auto* particle = particles_[i];
            const int age = int(elapsed) - i * 47;
            if (age < 0) continue;
            lv_obj_remove_flag(particle, LV_OBJ_FLAG_HIDDEN);
            const int duration = 1800 + (i % 5) * 170;
            const float t = float(age % duration) / duration;
            const int side = i % 2 ? 1 : -1;
            const int x = 44 + int((67 + i % 7 * 5) * t * (2 - t) + 5 * std::sin(t * 14 + i));
            const int y = -18 + int(120 * t - (360 + i % 4 * 30) * t * (1 - t));
            lv_obj_set_pos(particle, side * x, y);
            lv_obj_set_style_opa(particle, t > 0.8f ? int(1250 * (1 - t)) : 255, 0);
        }
    }

private:
    static constexpr int kCount = 18;
    lv_obj_t* badge_;
    uint32_t started_;
    lv_obj_t* wisps_[3] = {};
    lv_obj_t* particles_[kCount] = {};
};
`;

export const APPLY_BIRTHDAY_IMPL = String.raw`
bool StackChanAvatarDisplay::ApplyBirthdayCake(const char* emotion)
{
    const bool lit = strcmp(emotion, "birthday_cake_lit") == 0;
    if (!lit && strcmp(emotion, "birthday_cake_confetti") != 0) return false;
    auto& stackchan = GetStackChan();
    auto& avatar = static_cast<DefaultAvatar&>(stackchan.avatar());
    auto* overlay = custom_overlay_ = CreateCustomOverlay(avatar.getPanel()->get());
    custom_emotion_ = emotion;
    photo_owns_modify_lock_ = !avatar.isModifyLocked();
    avatar.setModifyLock(true);
    avatar.setEmotion(Emotion::Happy);
    avatar.leftEye().setVisible(false);
    avatar.rightEye().setVisible(false);
    avatar.mouth().setVisible(false);
    lv_obj_set_style_bg_color(overlay, lv_color_hex(0x25344D), 0);
    lv_obj_set_style_bg_opa(overlay, LV_OPA_COVER, 0);
    lv_obj_add_flag(overlay, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_remove_flag(overlay, LV_OBJ_FLAG_EVENT_BUBBLE);
    lv_obj_remove_flag(overlay, LV_OBJ_FLAG_GESTURE_BUBBLE);
    lv_obj_add_event_cb(overlay, [](lv_event_t* event) { lv_event_stop_bubbling(event); }, LV_EVENT_ALL, nullptr);
    lv_obj_t* badge = nullptr;
    if (lit) {
        badge = PoseShape(overlay, 107, -56, 66, 54, 18, 0xFFDE76);
        lv_obj_add_flag(badge, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(badge, LV_OBJ_FLAG_CLICKABLE);
        lv_obj_remove_flag(badge, LV_OBJ_FLAG_EVENT_BUBBLE);
        lv_obj_remove_flag(badge, LV_OBJ_FLAG_GESTURE_BUBBLE);
        auto* label = lv_label_create(badge);
        lv_obj_remove_flag(label, LV_OBJ_FLAG_CLICKABLE);
        lv_obj_set_style_text_font(label, static_cast<LvglTheme*>(current_theme_)->text_font()->font(), 0);
        lv_obj_set_style_text_color(label, lv_color_hex(0x302132), 0);
        lv_label_set_text(label, "吹");
        lv_obj_center(label);
        lv_obj_add_event_cb(badge, [](lv_event_t* event) {
            lv_event_stop_bubbling(event);
            lv_event_stop_processing(event);
            auto* display = static_cast<StackChanAvatarDisplay*>(lv_event_get_user_data(event));
            display->StopCustomEmotionVisuals();
            display->ApplyBirthdayCake("birthday_cake_confetti");
            Application::GetInstance().Schedule([]() {
                Application::GetInstance().SendMcpMessage("{\"jsonrpc\":\"2.0\",\"method\":\"notifications/stackchan/birthday_blow\"}");
            });
        }, LV_EVENT_CLICKED, this);
    } else {
        auto heart = std::make_unique<HeartDecorator>(overlay, 0, 0);
        heart->setPosition(-104, -68);
        heart->setRotation(0);
        custom_decorator_ids_.push_back(avatar.addDecorator(std::move(heart)));
    }
    game_modifier_id_ = stackchan.addModifier(std::make_unique<BirthdayCakeModifier>(overlay, badge));
    // Local failsafe if the connection disappears before the gateway restores the face.
    game_timer_ = lv_timer_create([](lv_timer_t* timer) {
        static_cast<StackChanAvatarDisplay*>(lv_timer_get_user_data(timer))->StopCustomEmotionVisuals();
    }, lit ? 24000 : 16000, this);
    return true;
}
`;
