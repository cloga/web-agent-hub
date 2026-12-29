'use strict';

const VOLCENGINE_MODERATOR_VOICE = 'multi_female_wenroushunv_v3_uranus_bigtts';
const AZURE_MODERATOR_VOICE = 'zh-CN-XiaochenNeural';

const GAME_VOICE_PAIRS = Object.freeze([
  Object.freeze({ role: 'moderator', volcengine: VOLCENGINE_MODERATOR_VOICE, azure: AZURE_MODERATOR_VOICE }),
  Object.freeze({ role: 'seat', volcengine: 'multi_male_taocheng_v3_uranus_bigtts', azure: 'zh-CN-YunyangNeural' }),
  Object.freeze({ role: 'seat', volcengine: 'multi_female_chunribu_v3_uranus_bigtts', azure: 'zh-CN-XiaoyiNeural' }),
  Object.freeze({ role: 'seat', volcengine: 'multi_male_yangguangqingnian_v3_uranus_bigtts', azure: 'zh-CN-YunxiNeural' }),
  Object.freeze({ role: 'seat', volcengine: 'multi_female_tuanzi_v3_uranus_bigtts', azure: 'zh-CN-XiaoxiaoNeural' }),
  Object.freeze({ role: 'seat', volcengine: 'multi_male_kailangdidi_v3_uranus_bigtts', azure: 'zh-CN-YunjianNeural' }),
  Object.freeze({ role: 'seat', volcengine: 'multi_female_wenrouxiaoya_v3_uranus_bigtts', azure: 'zh-CN-YunzeNeural' }),
]);

const SEAT_VOICE_POOL = Object.freeze(GAME_VOICE_PAIRS.filter((p) => p.role === 'seat').map((p) => p.volcengine));
const AZURE_SEAT_VOICE_POOL = Object.freeze(GAME_VOICE_PAIRS.filter((p) => p.role === 'seat').map((p) => p.azure));

const ALLOWED_VOLCENGINE_GAME_VOICES = Object.freeze(GAME_VOICE_PAIRS.map((p) => p.volcengine));
const ALLOWED_AZURE_VOICES = Object.freeze(GAME_VOICE_PAIRS.map((p) => p.azure));
const ALLOWED_GAME_VOICES = Object.freeze([...ALLOWED_VOLCENGINE_GAME_VOICES, ...ALLOWED_AZURE_VOICES]);

function mapGameVoiceToProvider(voice, provider = 'volcengine') {
  const clean = String(voice || '').trim();
  const target = String(provider || 'volcengine').trim().toLowerCase() === 'azure' ? 'azure' : 'volcengine';
  const matched = clean ? GAME_VOICE_PAIRS.find((p) => p.volcengine === clean || p.azure === clean) : null;
  if (matched) return matched[target];
  return target === 'azure' ? AZURE_MODERATOR_VOICE : VOLCENGINE_MODERATOR_VOICE;
}

module.exports = {
  VOLCENGINE_MODERATOR_VOICE,
  AZURE_MODERATOR_VOICE,
  GAME_VOICE_PAIRS,
  SEAT_VOICE_POOL,
  AZURE_SEAT_VOICE_POOL,
  ALLOWED_VOLCENGINE_GAME_VOICES,
  ALLOWED_AZURE_VOICES,
  ALLOWED_GAME_VOICES,
  mapGameVoiceToProvider,
};
