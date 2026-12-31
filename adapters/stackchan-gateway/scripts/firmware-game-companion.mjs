const POSES = [
  ['game_companion_idle', 'Idle'],
  ['game_wolf_clap', 'WolfClap'],
  ['game_sunglasses_mock', 'SunglassesMock'],
];
export const GAME_COMPANION_EMOTIONS = POSES.map(([name]) => name);

export const GAME_COMPANION_HELPERS = `
enum class GameCompanionPose { ${POSES.map(([, pose]) => pose).join(', ')} };
constexpr struct { const char* name; GameCompanionPose pose; } kGameCompanionPoses[] = {
${POSES.map(([name, pose]) => `    {"${name}", GameCompanionPose::${pose}},`).join('\n')}
};

lv_obj_t* CreateGameCorner(lv_obj_t* overlay, int width = 76, int height = 62, int inset = 8)
{
    auto* corner = lv_obj_create(overlay);
    lv_obj_remove_style_all(corner);
    lv_obj_remove_flag(corner, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_remove_flag(corner, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_set_size(corner, width, height);
    lv_obj_align(corner, LV_ALIGN_BOTTOM_RIGHT, -inset, -inset);
    return corner;
}

void DrawGamepad(lv_obj_t* corner)
{
    constexpr uint32_t rim = 0x96E1F9;
    constexpr uint32_t shell = 0x334468;
    for (int x : {-19, 19}) {
        PoseShape(corner, x, 16, 21, 25, 9, rim, x < 0 ? 260 : -260);
        PoseShape(corner, x, 15, 16, 20, 7, shell, x < 0 ? 260 : -260);
    }
    PoseShape(corner, 0, 4, 59, 28, 12, rim);
    PoseShape(corner, 0, 4, 54, 23, 10, shell);
    PoseShape(corner, -16, 4, 15, 5, 2, 0xEFFAFF);
    PoseShape(corner, -16, 4, 5, 15, 2, 0xEFFAFF);
    PoseShape(corner, 0, -3, 8, 3, 2, 0x7196BF);
    PoseShape(corner, 16, -2, 5, 5, LV_RADIUS_CIRCLE, 0xFFD76C);
    PoseShape(corner, 22, 4, 5, 5, LV_RADIUS_CIRCLE, 0xFF83AC);
    PoseShape(corner, 16, 10, 5, 5, LV_RADIUS_CIRCLE, 0x83E1C5);
    PoseShape(corner, 10, 4, 5, 5, LV_RADIUS_CIRCLE, 0x97BBFF);
}

class WolfClapModifier : public Modifier {
public:
    WolfClapModifier(lv_obj_t* leftPaw, lv_obj_t* rightPaw, lv_obj_t* sparks)
        : _leftPaw(leftPaw), _rightPaw(rightPaw), _sparks(sparks) {}

    void _update(Modifiable&) override
    {
        const uint32_t step = (GetHAL().millis() - _startedAt) / 50;
        if (step == _step) return;
        _step = step;
        static constexpr int reach[] = {17, 13, 8, 6, 10, 15};
        const int distance = reach[step % 6];
        lv_obj_set_x(_leftPaw, -distance);
        lv_obj_set_x(_rightPaw, distance);
        if (distance <= 8) lv_obj_remove_flag(_sparks, LV_OBJ_FLAG_HIDDEN);
        else lv_obj_add_flag(_sparks, LV_OBJ_FLAG_HIDDEN);
    }

private:
    lv_obj_t* _leftPaw;
    lv_obj_t* _rightPaw;
    lv_obj_t* _sparks;
    uint32_t _startedAt = GetHAL().millis();
    uint32_t _step = 0;
};

std::unique_ptr<WolfClapModifier> DrawClappingWolf(lv_obj_t* corner)
{
    constexpr uint32_t pink = 0xFF85B3;
    constexpr uint32_t light = 0xFFD6E7;
    constexpr uint32_t dark = 0x572A50;
    for (int x : {-15, 15}) {
        PoseShape(corner, x, -20, 16, 16, 2, pink, 450);
        PoseShape(corner, x, -19, 9, 9, 2, light, 450);
    }
    PoseShape(corner, 0, -4, 46, 36, LV_RADIUS_CIRCLE, pink);
    PoseShape(corner, 0, 4, 24, 14, LV_RADIUS_CIRCLE, light);
    for (int x : {-10, 10}) {
        PoseShape(corner, x, -7, 5, 7, LV_RADIUS_CIRCLE, dark);
        PoseShape(corner, x - 1, -9, 2, 2, LV_RADIUS_CIRCLE, 0xFFFFFF);
        PoseShape(corner, x * 2, 1, 6, 4, LV_RADIUS_CIRCLE, 0xF95896);
    }
    PoseShape(corner, 0, 1, 7, 5, LV_RADIUS_CIRCLE, dark);
    PoseShape(corner, 0, 7, 7, 4, LV_RADIUS_CIRCLE, 0x9D476D);
    auto* sparks = PoseShape(corner, 0, 15, 64, 20, 0, 0);
    lv_obj_set_style_bg_opa(sparks, LV_OPA_TRANSP, 0);
    PoseSparkle(sparks, -24, 0, 11, 0xFFE476);
    PoseSparkle(sparks, 24, -3, 13, 0xFFF3E7);
    lv_obj_add_flag(sparks, LV_OBJ_FLAG_HIDDEN);
    auto* left = PoseShape(corner, -17, 21, 13, 14, LV_RADIUS_CIRCLE, light);
    auto* right = PoseShape(corner, 17, 21, 13, 14, LV_RADIUS_CIRCLE, light);
    for (auto* paw : {left, right}) {
        PoseShape(paw, 0, 1, 6, 6, LV_RADIUS_CIRCLE, pink);
    }
    return std::make_unique<WolfClapModifier>(left, right, sparks);
}

class SunglassesLaughModifier : public Modifier {
public:
    explicit SunglassesLaughModifier(lv_obj_t* mouth) : _mouth(mouth) {}

    void _update(Modifiable&) override
    {
        const uint32_t step = (GetHAL().millis() - _startedAt) / 60;
        if (step == _step) return;
        _step = step;
        static constexpr int height[] = {12, 22, 32, 26, 18};
        static constexpr int offset[] = {46, 43, 39, 42, 47};
        lv_obj_set_height(_mouth, height[step % 5]);
        lv_obj_set_y(_mouth, offset[step % 5]);
    }

private:
    lv_obj_t* _mouth;
    uint32_t _startedAt = GetHAL().millis();
    uint32_t _step = 0;
};`;

export const APPLY_GAME_COMPANION_IMPL = `
bool StackChanAvatarDisplay::ApplyGameCompanion(const char* emotion)
{
    for (const auto& entry : kGameCompanionPoses) {
        if (strcmp(emotion, entry.name) != 0) continue;
        auto& stackchan = GetStackChan();
        auto& avatar = static_cast<DefaultAvatar&>(stackchan.avatar());
        custom_emotion_ = emotion;
        custom_overlay_ = CreateCustomOverlay(avatar.getPanel()->get());
        avatar.setEmotion(Emotion::Happy);
        if (entry.pose == GameCompanionPose::SunglassesMock) {
            photo_owns_modify_lock_ = !avatar.isModifyLocked();
            avatar.setModifyLock(true);
            avatar.leftEye().setVisible(false);
            avatar.rightEye().setVisible(false);
            avatar.mouth().setVisible(false);
            DrawSunglasses(custom_overlay_);
            auto* mouth = PoseShape(custom_overlay_, 0, 46, 47, 12, LV_RADIUS_CIRCLE, 0x572A50);
            PoseShape(mouth, 0, -2, 24, 5, LV_RADIUS_CIRCLE, 0xFFF3E7);
            game_modifier_id_ = stackchan.addModifier(std::make_unique<SunglassesLaughModifier>(mouth));
        } else {
            auto* corner = CreateGameCorner(custom_overlay_);
            if (entry.pose == GameCompanionPose::Idle) DrawGamepad(corner);
            else game_modifier_id_ = stackchan.addModifier(DrawClappingWolf(corner));
        }
        return true;
    }
    return false;
}`;
