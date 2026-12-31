export const MINI_GAME_EMOTIONS = Object.freeze([
  'game_eat_menu', 'game_eat_latiao', 'game_eat_bread', 'game_eat_cake', 'game_eat_chili', 'game_eat_bittermelon',
  'game_drink_water', 'game_nap_zzz', 'game_magic_sparkle',
]);

// Injected after the shared photo geometry helpers, using the same overlay ownership.
export const MINI_GAME_HELPERS = `
enum class MiniGame { Menu, Latiao, Bread, Cake, Chili, Bittermelon, Water, Nap, Magic };
constexpr struct { const char* name; const char* label; MiniGame game; } kMiniGames[] = {
    {"game_eat_menu", "吃点东西", MiniGame::Menu},
    {"game_eat_latiao", "辣条", MiniGame::Latiao},
    {"game_eat_bread", "面包", MiniGame::Bread},
    {"game_eat_cake", "蛋糕", MiniGame::Cake},
    {"game_eat_chili", "辣椒", MiniGame::Chili},
    {"game_eat_bittermelon", "苦瓜", MiniGame::Bittermelon},
    {"game_drink_water", "喝水", MiniGame::Water},
    {"game_nap_zzz", "打盹", MiniGame::Nap},
    {"game_magic_sparkle", "魔术", MiniGame::Magic},
};

lv_obj_t* GameGroup(lv_obj_t* parent, int width, int height, int x = 0, int y = 0)
{
    auto* group = lv_obj_create(parent);
    lv_obj_remove_style_all(group);
    lv_obj_remove_flag(group, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_remove_flag(group, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_set_size(group, width, height);
    lv_obj_align(group, LV_ALIGN_CENTER, x, y);
    return group;
}

void GameFood(lv_obj_t* parent, MiniGame game)
{
    switch (game) {
        case MiniGame::Latiao:
            for (int x : {-12, 0, 12}) {
                PoseShape(parent, x, 0, 10, 32, 4, 0xFF5733, -120);
                for (int y : {-8, 0, 8}) PoseShape(parent, x, y, 6, 2, 1, 0xFFD18B);
            }
            break;
        case MiniGame::Bread:
            PoseShape(parent, 0, 0, 42, 34, 10, 0xD89035);
            PoseShape(parent, 0, 1, 32, 25, 8, 0xFFE1A3);
            for (int x : {-10, 5}) PoseShape(parent, x, 6, 3, 3, 1, 0xE9AE60);
            break;
        case MiniGame::Cake:
            PoseShape(parent, 0, 7, 42, 24, 5, 0xFFD182);
            PoseShape(parent, 0, 2, 42, 7, 3, 0xFF91AD);
            PoseShape(parent, 0, -5, 44, 11, 5, 0xFFF3E7);
            PoseShape(parent, 0, -16, 11, 11, LV_RADIUS_CIRCLE, 0xF44455);
            PoseShape(parent, 2, -23, 3, 9, 2, 0x64BB64, 250);
            break;
        case MiniGame::Chili:
            PoseShape(parent, 1, 2, 16, 35, 8, 0xFF3444, 300);
            PoseShape(parent, 10, -17, 6, 13, 3, 0x69C45C, 300);
            PoseShape(parent, 4, -2, 3, 16, 2, 0xFFAAA2, 300);
            break;
        case MiniGame::Bittermelon:
            PoseShape(parent, 0, 0, 24, 40, LV_RADIUS_CIRCLE, 0x72C957, -200);
            for (int x : {-7, 0, 7}) {
                for (int y : {-11, 0, 11}) PoseShape(parent, x, y, 5, 7, 3, 0x3F923F);
            }
            break;
        case MiniGame::Water:
            PoseShape(parent, 0, 5, 36, 38, 7, 0x83DBFF);
            PoseShape(parent, 0, -8, 29, 5, 2, 0xE0F7FF);
            PoseShape(parent, 4, 5, 4, 19, 2, 0xC9F3FF);
            break;
        case MiniGame::Nap:
            PoseShape(parent, 0, 0, 42, 42, LV_RADIUS_CIRCLE, 0xFFE180);
            PoseShape(parent, 12, -9, 34, 34, LV_RADIUS_CIRCLE, 0x152338);
            break;
        case MiniGame::Magic:
            PoseShape(parent, 0, -4, 34, 32, 5, 0x856AE8);
            PoseShape(parent, 0, 13, 54, 8, 4, 0xB8A1FF);
            PoseShape(parent, 0, 5, 34, 6, 1, 0xFFD545);
            break;
        default: break;
    }
}

class MiniGameModifier : public Modifier {
public:
    MiniGameModifier(MiniGame game, lv_obj_t* overlay, std::vector<int>& decorators)
        : _game(game), _overlay(overlay), _decorators(decorators), _started(GetHAL().millis())
    {
        _actor = GameGroup(overlay, 70, 85, 120, 80);
        GameFood(_actor, game);
        if (game >= MiniGame::Latiao && game <= MiniGame::Water) {
            // Palm, wrist, thumb and three tiny fingers hold the food.
            PoseShape(_actor, 4, 34, 28, 22, 10, 0xFFD4B0);
            PoseShape(_actor, 13, 47, 16, 20, 6, 0xFFAEB0, -200);
            PoseShape(_actor, -11, 25, 11, 18, 5, 0xFFD4B0, -350);
            for (int x : {-4, 4, 12}) PoseShape(_actor, x, 24, 7, 17, 4, 0xFFE1C7);
        }
        _mouth = PoseShape(overlay, 0, 40, 32, 12, LV_RADIUS_CIRCLE, 0xFFF3E7);
        _reaction = GameGroup(overlay, 320, 240);
        lv_obj_add_flag(_reaction, LV_OBJ_FLAG_HIDDEN);
        const bool bad = game == MiniGame::Chili || game == MiniGame::Bittermelon;
        static constexpr lv_point_precise_t smile[] = {{0, 0}, {8, 8}, {20, 12}, {32, 8}, {40, 0}};
        static constexpr lv_point_precise_t squint[] = {{0, 0}, {15, 8}, {0, 16}};
        static constexpr lv_point_precise_t wave[] = {{0, 8}, {8, 0}, {16, 8}, {24, 0}, {32, 8}, {40, 0}};
        for (int x : {-70, 70}) {
            if (bad) PoseLine(_reaction, squint, x, -16, 6, 0xFFF3E7);
            else PoseLine(_reaction, smile, x, -16, 6, 0xFFF3E7);
        }
        if (bad) PoseLine(_reaction, wave, 0, 40, 6, 0xFFF3E7);
        else PoseLine(_reaction, smile, 0, 40, 7, 0xFFF3E7);
        _extra = GameGroup(overlay, 80, 80, 95, -60);
        if (game == MiniGame::Water) {
            for (int x : {-15, 5, 20}) PoseShape(_extra, x, 0, 8, 13, LV_RADIUS_CIRCLE, 0x83DBFF);
        } else if (game == MiniGame::Nap) {
            auto* zzz = lv_label_create(_extra);
            lv_label_set_text(zzz, "Z z");
            lv_obj_set_style_text_color(zzz, lv_color_hex(0xDCD5FF), 0);
            lv_obj_center(zzz);
        } else if (game == MiniGame::Magic) {
            for (int x : {-24, 0, 24}) PoseSparkle(_extra, x, x / 2, 19, 0xFFD545);
        }
    }

    void _update(Modifiable& stackchan) override
    {
        if (!stackchan.hasAvatar()) return;
        const uint32_t elapsed = GetHAL().millis() - _started;
        auto& avatar = stackchan.avatar();
        if (_game >= MiniGame::Water) {
            lv_obj_align(_actor, LV_ALIGN_CENTER, _game == MiniGame::Water ? 26 : -105, 42);
            lv_obj_align(_extra, LV_ALIGN_CENTER, 95, -60 - (elapsed / 120 % 10));
            lv_obj_set_style_opa(_extra, _game == MiniGame::Magic && elapsed / 240 % 2 ? LV_OPA_30 : LV_OPA_COVER, 0);
            lv_obj_set_height(_mouth, _game == MiniGame::Water && elapsed / 200 % 2 ? 20 : 8);
            if (_game == MiniGame::Nap) {
                avatar.leftEye().setVisible(false);
                avatar.rightEye().setVisible(false);
                lv_obj_remove_flag(_reaction, LV_OBJ_FLAG_HIDDEN);
            }
            return;
        }
        if (elapsed < 2800) {
            // Ease the hand into the mouth, then chew; never move physical servos.
            const int p = elapsed < 2200 ? elapsed : 2200;
            const int eased = p * (4400 - p) / 2200;
            lv_obj_align(_actor, LV_ALIGN_CENTER, 120 - eased * 112 / 2200, 80 - eased * 42 / 2200);
            lv_obj_set_height(_mouth, elapsed / 180 % 2 ? 22 : 8);
            return;
        }
        if (!_reacted) {
            _reacted = true;
            lv_obj_add_flag(_actor, LV_OBJ_FLAG_HIDDEN);
            lv_obj_add_flag(_mouth, LV_OBJ_FLAG_HIDDEN);
            lv_obj_remove_flag(_reaction, LV_OBJ_FLAG_HIDDEN);
            avatar.leftEye().setVisible(false);
            avatar.rightEye().setVisible(false);
            const bool bad = _game == MiniGame::Chili || _game == MiniGame::Bittermelon;
            avatar.setEmotion(bad ? Emotion::Sad : Emotion::Happy);
            if (bad) {
                auto sweat = std::make_unique<SweatDecorator>(_overlay);
                sweat->setPosition(105, -48);
                _decorators.push_back(avatar.addDecorator(std::move(sweat)));
            } else {
                auto heart = std::make_unique<HeartDecorator>(_overlay);
                heart->setPosition(105, -58);
                _decorators.push_back(avatar.addDecorator(std::move(heart)));
                _decorators.push_back(avatar.addDecorator(std::make_unique<ShyDecorator>(_overlay)));
            }
        }
        if (_game == MiniGame::Chili || _game == MiniGame::Bittermelon) {
            lv_obj_align(_reaction, LV_ALIGN_CENTER, elapsed / 90 % 2 ? -3 : 3, 0);
        }
    }

private:
    MiniGame _game;
    lv_obj_t* _overlay;
    std::vector<int>& _decorators;
    uint32_t _started;
    lv_obj_t* _actor;
    lv_obj_t* _mouth;
    lv_obj_t* _reaction;
    lv_obj_t* _extra;
    bool _reacted = false;
};
`;

export const APPLY_MINI_GAME_IMPL = `
bool StackChanAvatarDisplay::ApplyMiniGame(const char* emotion)
{
    for (const auto& entry : kMiniGames) {
        if (strcmp(emotion, entry.name) != 0) continue;
        auto& stackchan = GetStackChan();
        auto& avatar = static_cast<DefaultAvatar&>(stackchan.avatar());
        custom_emotion_ = emotion;
        custom_overlay_ = GameGroup(avatar.getPanel()->get(), 320, 240);
        photo_owns_modify_lock_ = !avatar.isModifyLocked();
        avatar.setModifyLock(true);
        avatar.setEmotion(Emotion::Neutral);
        const bool menu = entry.game == MiniGame::Menu;
        if (menu) {
            auto* overlay = custom_overlay_;
            lv_obj_set_style_bg_color(overlay, lv_color_hex(0x152338), 0);
            lv_obj_set_style_bg_opa(overlay, LV_OPA_COVER, 0);
            lv_obj_add_flag(overlay, LV_OBJ_FLAG_CLICKABLE);
            lv_obj_remove_flag(overlay, LV_OBJ_FLAG_EVENT_BUBBLE);
            lv_obj_remove_flag(overlay, LV_OBJ_FLAG_GESTURE_BUBBLE);
            lv_obj_add_event_cb(overlay, [](lv_event_t* event) { lv_event_stop_bubbling(event); }, LV_EVENT_ALL, nullptr);
            const auto* font = static_cast<LvglTheme*>(current_theme_)->text_font()->font();
            auto* title = lv_label_create(overlay);
            lv_obj_set_style_text_font(title, font, 0);
            lv_obj_set_style_text_color(title, lv_color_hex(0xFFFFFF), 0);
            lv_label_set_text(title, "想吃哪一个？");
            lv_obj_align(title, LV_ALIGN_CENTER, 0, -100);
            for (int i = 0; i < 6; ++i) {
                auto* card = PoseShape(overlay, (i % 3 - 1) * 104, i < 3 ? -35 : 49, 94, 76, 16, 0x2C405A);
                lv_obj_add_flag(card, LV_OBJ_FLAG_CLICKABLE);
                lv_obj_remove_flag(card, LV_OBJ_FLAG_EVENT_BUBBLE);
                lv_obj_remove_flag(card, LV_OBJ_FLAG_GESTURE_BUBBLE);
                lv_obj_set_user_data(card, const_cast<char*>(i < 5 ? kMiniGames[i + 1].name : "neutral"));
                auto* icon = GameGroup(card, 50, 45, 0, -12);
                if (i < 5) GameFood(icon, kMiniGames[i + 1].game);
                auto* label = lv_label_create(card);
                lv_obj_remove_flag(label, LV_OBJ_FLAG_CLICKABLE);
                lv_obj_set_style_text_font(label, font, 0);
                lv_obj_set_style_text_color(label, lv_color_hex(0xFFFFFF), 0);
                lv_label_set_text(label, i < 5 ? kMiniGames[i + 1].label : "取消");
                lv_obj_align(label, LV_ALIGN_CENTER, 0, i < 5 ? 24 : 0);
                lv_obj_add_event_cb(card, [](lv_event_t* event) {
                    lv_event_stop_bubbling(event);
                    lv_event_stop_processing(event);
                    auto* display = static_cast<StackChanAvatarDisplay*>(lv_event_get_user_data(event));
                    const auto* name = static_cast<const char*>(lv_obj_get_user_data(lv_event_get_target_obj(event)));
                    // LVGL already holds the display lock; dispatch locally before notifying the gateway.
                    display->StopCustomEmotionVisuals();
                    if (strcmp(name, "neutral") != 0) display->ApplyMiniGame(name);
                    auto payload = std::string("{\\"jsonrpc\\":\\"2.0\\",\\"method\\":\\"notifications/stackchan/mini_game\\",\\"params\\":{\\"emotion\\":\\"") + name + "\\"}}";
                    Application::GetInstance().Schedule([payload]() { Application::GetInstance().SendMcpMessage(payload); });
                }, LV_EVENT_CLICKED, this);
            }
        } else {
            avatar.mouth().setVisible(false);
            game_modifier_id_ = stackchan.addModifier(std::make_unique<MiniGameModifier>(entry.game, custom_overlay_, custom_decorator_ids_));
        }
        game_timer_ = lv_timer_create([](lv_timer_t* timer) {
            auto* display = static_cast<StackChanAvatarDisplay*>(lv_timer_get_user_data(timer));
            display->StopCustomEmotionVisuals();
        }, menu ? 20000 : 5600, this);
        return true;
    }
    return false;
}
`;
