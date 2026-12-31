const THEMES = ['Beijing', 'Shanghai', 'Beach', 'Mountain', 'Snow', 'Paris', 'Amusement', 'Desert', 'Space', 'Town'];
export const PLACE_EMOTIONS = THEMES.map((theme) => `place_${theme.toLowerCase()}`);

export const PLACE_HELPERS = `
enum class Scenery { ${THEMES.join(', ')} };
constexpr struct { const char* name; Scenery theme; } kPlaces[] = {
${THEMES.map((theme, i) => `    {"${PLACE_EMOTIONS[i]}", Scenery::${theme}},`).join('\n')}
};

class PostcardModifier : public Modifier {
public:
    PostcardModifier(lv_obj_t* glow, lv_obj_t* cloud) : glow_(glow), cloud_(cloud) {}

    void _update(Modifiable&) override
    {
        const uint32_t step = (GetHAL().millis() - start_) / 180;
        if (step == last_) return;
        last_ = step;
        static constexpr int drift[] = {0, 1, 2, 3, 4, 3, 2, 1, 0, -1, -2, -3, -4, -3, -2, -1};
        const int dx = drift[step % 16];
        lv_obj_set_x(cloud_, -32 + dx);
        lv_obj_set_style_bg_opa(glow_, 100 + 16 * dx, 0);
    }

private:
    lv_obj_t* glow_;
    lv_obj_t* cloud_;
    uint32_t start_ = GetHAL().millis();
    uint32_t last_ = 0;
};

std::unique_ptr<PostcardModifier> DrawPostcard(lv_obj_t* overlay, Scenery theme)
{
    constexpr uint32_t white = 0xFFFCF4, gold = 0xFFD15C, pink = 0xF87987, ink = 0x514876;
    const bool night = theme == Scenery::Space || theme == Scenery::Shanghai;
    auto* frame = CreateGameCorner(overlay, 122, 86, 6);
    lv_obj_set_style_bg_color(frame, lv_color_hex(white), 0);
    lv_obj_set_style_bg_opa(frame, LV_OPA_COVER, 0);
    lv_obj_set_style_radius(frame, 12, 0);
    auto* sky = PoseShape(frame, 0, 0, 114, 78, 9, night ? 0x34336C : theme == Scenery::Desert ? 0xFFB784 : 0x8DDBFF);
    lv_obj_set_style_clip_corner(sky, true, 0);
    auto* glow = PoseShape(sky, 36, -22, 28, 28, LV_RADIUS_CIRCLE, white);
    lv_obj_set_style_bg_opa(glow, 100, 0);
    PoseShape(sky, 36, -22, 18, 18, LV_RADIUS_CIRCLE, night ? white : gold);
    auto* cloud = PoseShape(sky, -32, -23, 32, 19, 0, white);
    lv_obj_set_style_bg_opa(cloud, LV_OPA_TRANSP, 0);
    if (night) {
        PoseSparkle(cloud, -8, 2, 10, gold);
        PoseSparkle(cloud, 8, -3, 7, white);
    } else {
        PoseShape(cloud, 0, 3, 31, 9, 5, white);
        PoseShape(cloud, -3, -1, 15, 15, LV_RADIUS_CIRCLE, white);
    }

    const auto ground = [sky](uint32_t color) { PoseShape(sky, 0, 30, 114, 24, 0, color); };
    switch (theme) {
        case Scenery::Beijing:
            ground(0x80CC8C);
            PoseShape(sky, 0, 14, 94, 20, 3, 0xD64849);
            for (int x : {-27, 0, 27}) PoseShape(sky, x, 18, 12, 15, 6, 0x882C42);
            for (int y : {0, -12}) {
                PoseShape(sky, 0, y, 64 + y, 11, 2, 0xEE6553);
                for (int x : {-20, -10, 0, 10, 20}) PoseShape(sky, x, y, 4, 7, 1, gold);
                PoseShape(sky, 0, y - 6, 84 + y, 6, 3, gold);
                PoseShape(sky, 0, y - 9, 62 + y, 4, 2, 0xF59637);
            }
            break;
        case Scenery::Shanghai:
            ground(0x4874B8);
            for (int x : {-46, -32, 9, 23, 40}) {
                const int height = x == 23 ? 38 : x == -32 ? 27 : 18;
                PoseShape(sky, x, 18 - height / 2, 12, height, 2, 0x8197E9);
                for (int y = 12; y > 20 - height; y -= 8) PoseShape(sky, x, y, 6, 3, 1, gold);
                PoseShape(sky, x, 26 + x % 3, 12, 2, 1, 0x8AE4FF);
            }
            PoseShape(sky, -12, -7, 4, 53, 2, white);
            for (int tilt : {-200, 200}) PoseShape(sky, tilt / 32 - 12, 10, 4, 19, 2, white, tilt);
            PoseShape(sky, -12, 1, 20, 20, LV_RADIUS_CIRCLE, pink);
            PoseShape(sky, -12, -19, 12, 12, LV_RADIUS_CIRCLE, pink);
            break;
        case Scenery::Beach:
            PoseShape(sky, 0, 12, 114, 32, 0, 0x20BFCB);
            for (int x : {-40, -8, 24, 44}) PoseShape(sky, x, 7 + x % 7, 16, 3, 2, white);
            ground(0xFFE4A8);
            PoseShape(sky, -15, 9, 4, 35, 2, ink, 140);
            PoseShape(sky, -11, -9, 48, 15, 8, pink, 140);
            PoseShape(sky, -11, -9, 14, 15, 6, white, 140);
            PoseSparkle(sky, 25, 26, 11, 0xFF9364);
            break;
        case Scenery::Mountain:
            for (int x : {-34, 33, 0}) {
                int y = x == 0 ? 10 : 24;
                PoseShape(sky, x, y, 52, 52, 4, x == 0 ? 0x338F87 : 0x6FC7A3, 450);
                PoseShape(sky, x, y - 24, 16, 16, 2, white, 450);
            }
            ground(0xA1DB78);
            PoseShape(sky, 0, 32, 25, 36, 12, 0x69BEFB, 330);
            break;
        case Scenery::Snow:
            ground(white);
            for (int x : {-43, 28, 43}) {
                PoseShape(sky, x, 11, 20, 20, 3, 0x408887, 450);
                PoseShape(sky, x, 2, 15, 15, 3, white, 450);
            }
            PoseShape(sky, -9, 15, 32, 32, LV_RADIUS_CIRCLE, white);
            PoseShape(sky, -9, -7, 22, 22, LV_RADIUS_CIRCLE, white);
            for (int x : {-13, -5}) PoseShape(sky, x, -9, 3, 4, 2, ink);
            PoseShape(sky, -9, 2, 22, 5, 2, pink);
            PoseSparkle(sky, 12, -23, 10, white);
            break;
        case Scenery::Paris:
            ground(0x84D19B);
            for (int side : {-1, 1}) {
                PoseShape(sky, side * 12, 4, 7, 47, 2, ink, -side * 230);
                PoseShape(sky, side * 38, 14, 20, 20, LV_RADIUS_CIRCLE, pink);
            }
            PoseShape(sky, 0, -19, 6, 25, 2, ink);
            PoseShape(sky, 0, -7, 23, 5, 2, ink);
            PoseShape(sky, 0, 9, 36, 6, 2, ink);
            PoseSparkle(sky, 0, -30, 10, gold);
            break;
        case Scenery::Amusement: {
            ground(0x97DC99);
            for (int tilt : {-240, 240}) PoseShape(sky, -tilt / 24, 13, 5, 34, 2, ink, tilt);
            auto* wheel = PoseShape(sky, 0, -5, 50, 50, LV_RADIUS_CIRCLE, white);
            lv_obj_set_style_bg_opa(wheel, LV_OPA_TRANSP, 0);
            lv_obj_set_style_border_color(wheel, lv_color_hex(pink), 0);
            lv_obj_set_style_border_width(wheel, 3, 0);
            for (int tilt : {0, 450, 900, 1350}) PoseShape(sky, 0, -5, 3, 49, 1, white, tilt);
            for (int sign : {-1, 1}) {
                PoseShape(sky, 24 * sign, -5, 10, 10, 4, gold);
                PoseShape(sky, 0, -5 + 24 * sign, 10, 10, 4, pink);
                for (int x : {-17, 17}) PoseShape(sky, x, -5 + 17 * sign, 10, 10, 4, 0x9759CC);
            }
            PoseShape(sky, 0, -5, 12, 12, LV_RADIUS_CIRCLE, gold);
            break;
        }
        case Scenery::Desert:
            PoseShape(sky, 20, 23, 52, 52, 2, 0xCF7144, 450);
            PoseShape(sky, -30, 27, 110, 36, LV_RADIUS_CIRCLE, gold, 90);
            PoseShape(sky, 29, 36, 105, 34, LV_RADIUS_CIRCLE, 0xFFE29F, -110);
            PoseShape(sky, -24, 6, 8, 35, 4, 0x388E78);
            PoseShape(sky, -28, 5, 18, 7, 3, 0x388E78);
            PoseShape(sky, -35, 0, 6, 15, 3, 0x388E78);
            break;
        case Scenery::Space:
            PoseShape(sky, -8, 6, 43, 43, LV_RADIUS_CIRCLE, 0xB184EC);
            PoseShape(sky, -8, 6, 73, 8, 4, gold, -180);
            PoseShape(sky, -16, -4, 9, 9, LV_RADIUS_CIRCLE, 0xE3CBFF);
            PoseSparkle(sky, 38, 16, 14, white);
            PoseSparkle(sky, -42, 26, 9, gold);
            break;
        case Scenery::Town:
            ground(0x88D791);
            for (int x : {-35, 34, 0}) {
                const int y = x == 0 ? -6 : 3;
                PoseShape(sky, x, y, 23, 23, 2, x == 0 ? pink : 0x766ACA, 450);
                PoseShape(sky, x, y + 14, 25, 24, 2, white);
                PoseShape(sky, x - 5, y + 19, 7, 14, 3, ink);
                PoseShape(sky, x + 6, y + 10, 7, 7, 2, gold);
            }
            break;
    }
    return std::make_unique<PostcardModifier>(glow, cloud);
}`;

export const APPLY_PLACE_IMPL = `
bool StackChanAvatarDisplay::ApplyPlaceScenery(const char* emotion)
{
    for (const auto& entry : kPlaces) {
        if (strcmp(emotion, entry.name) != 0) continue;
        auto& stackchan = GetStackChan();
        auto& avatar = static_cast<DefaultAvatar&>(stackchan.avatar());
        custom_emotion_ = emotion;
        custom_overlay_ = CreateCustomOverlay(avatar.getPanel()->get());
        photo_owns_modify_lock_ = !avatar.isModifyLocked();
        avatar.setModifyLock(true);
        avatar.setEmotion(Emotion::Happy);
        // Default skin: -100 shifts the face 16 px left. Even a closed (90 px)
        // mouth ends at x=189, before the frame at x=192 on the 320x240 panel.
        avatar.leftEye().setPosition({-100, 0});
        avatar.rightEye().setPosition({-100, 0});
        avatar.mouth().setPosition({-100, 0});
        game_modifier_id_ = stackchan.addModifier(DrawPostcard(custom_overlay_, entry.theme));
        return true;
    }
    return false;
}`;
