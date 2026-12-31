import { temperatureToCelsius } from './homeAssistant.mjs';

const CACHE_TTL_MS = 10 * 60 * 1000;
const CITIES = [
  ['北京', 39.9, 116.4], ['上海', 31.2, 121.5], ['天津', 39.1, 117.2], ['重庆', 29.6, 106.6],
  ['广州', 23.1, 113.3], ['深圳', 22.5, 114.1], ['杭州', 30.3, 120.2], ['南京', 32.1, 118.8],
  ['成都', 30.7, 104.1], ['武汉', 30.6, 114.3], ['西安', 34.3, 108.9], ['郑州', 34.7, 113.6],
  ['长沙', 28.2, 112.9], ['合肥', 31.8, 117.3], ['济南', 36.7, 117.0], ['青岛', 36.1, 120.4],
  ['沈阳', 41.8, 123.4], ['大连', 38.9, 121.6], ['长春', 43.9, 125.3], ['哈尔滨', 45.8, 126.5],
  ['石家庄', 38.0, 114.5], ['太原', 37.9, 112.5], ['福州', 26.1, 119.3], ['厦门', 24.5, 118.1],
  ['南昌', 28.7, 115.9], ['南宁', 22.8, 108.3], ['海口', 20.0, 110.3], ['昆明', 25.0, 102.7],
  ['贵阳', 26.6, 106.7], ['兰州', 36.1, 103.8], ['西宁', 36.6, 101.8], ['银川', 38.5, 106.2],
  ['呼和浩特', 40.8, 111.7], ['乌鲁木齐', 43.8, 87.6], ['拉萨', 29.7, 91.1],
  ['香港', 22.3, 114.2], ['澳门', 22.2, 113.5], ['台北', 25.0, 121.6],
];
const HA_CONDITIONS = {
  'clear-night': '晴朗', cloudy: '阴天', exceptional: '异常天气', fog: '雾',
  hail: '冰雹', lightning: '雷暴', 'lightning-rainy': '雷雨', partlycloudy: '多云',
  pouring: '大雨', rainy: '雨', snowy: '雪', 'snowy-rainy': '雨夹雪', sunny: '晴',
  windy: '大风', 'windy-variant': '多云伴大风',
};
const WMO_CONDITIONS = {
  0: ['sunny', '晴'], 1: ['partlycloudy', '晴间多云'], 2: ['partlycloudy', '多云'], 3: ['cloudy', '阴天'],
  45: ['fog', '雾'], 48: ['fog', '冻雾'],
  51: ['rainy', '小毛毛雨'], 53: ['rainy', '毛毛雨'], 55: ['rainy', '强毛毛雨'],
  56: ['rainy', '轻微冻毛毛雨'], 57: ['rainy', '强冻毛毛雨'],
  61: ['rainy', '小雨'], 63: ['rainy', '中雨'], 65: ['pouring', '大雨'],
  66: ['rainy', '轻微冻雨'], 67: ['pouring', '强冻雨'],
  71: ['snowy', '小雪'], 73: ['snowy', '中雪'], 75: ['snowy', '大雪'], 77: ['snowy', '雪粒'],
  80: ['rainy', '小阵雨'], 81: ['rainy', '阵雨'], 82: ['pouring', '强阵雨'],
  85: ['snowy', '小阵雪'], 86: ['snowy', '强阵雪'],
  95: ['lightning', '雷暴'], 96: ['lightning-rainy', '雷暴伴小冰雹'], 99: ['lightning-rainy', '雷暴伴大冰雹'],
};

function cleanText(value, limit = 60) {
  return typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').trim().slice(0, limit) : '';
}

function number(value) {
  if ((typeof value !== 'number' && typeof value !== 'string') || String(value).trim() === '') return null;
  return Number.isFinite(Number(value)) ? Number(value) : null;
}

function coordinates(latitude, longitude) {
  const lat = number(latitude), lon = number(longitude);
  if (lat === null || lon === null || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  // Only this coarse pair may be used by an external provider. Never project it into results.
  return { latitude: Math.round(lat * 10) / 10, longitude: Math.round(lon * 10) / 10 };
}

function nearestCity(coords) {
  if (!coords) return '';
  const scale = Math.cos(coords.latitude * Math.PI / 180);
  const ranked = CITIES.map(([city, lat, lon]) => ({
    city, distance: Math.hypot(lat - coords.latitude, (lon - coords.longitude) * scale),
  })).sort((a, b) => a.distance - b.distance);
  return ranked[0].distance <= 0.8 ? ranked[0].city : '';
}

function windToKmh(value, unit) {
  const speed = number(value);
  const factor = { 'km/h': 1, kmh: 1, kph: 1, mph: 1.609344, 'm/s': 3.6 }[String(unit || '').trim().toLowerCase()];
  return speed !== null && speed >= 0 && factor ? Math.round(speed * factor * 10) / 10 : null;
}

function optionalNumber(key, value) {
  const parsed = number(value);
  return parsed === null ? {} : { [key]: parsed };
}

function condition(value, wmo = false) {
  if (wmo) {
    const [name, zh] = WMO_CONDITIONS[value] || ['unknown', '未知天气'];
    return { condition: name, conditionZh: zh };
  }
  const name = Object.hasOwn(HA_CONDITIONS, value) ? value : 'unknown';
  return { condition: name, conditionZh: HA_CONDITIONS[name] || '未知天气' };
}

function haForecast(items, unit) {
  if (!Array.isArray(items)) return [];
  const dates = new Set();
  return items.flatMap((item) => {
    const date = cleanText(item?.datetime || item?.date, 40).slice(0, 10);
    const tempMinC = temperatureToCelsius(item?.templow, unit);
    const tempMaxC = temperatureToCelsius(item?.temperature, unit);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || dates.has(date) || tempMinC === null || tempMaxC === null) return [];
    dates.add(date);
    return [{
      date, ...condition(item.condition), tempMinC, tempMaxC,
      ...optionalNumber('precipitationProbabilityPct', item.precipitation_probability),
    }];
  }).sort((a, b) => a.date.localeCompare(b.date));
}

export function createWeatherLocation({
  homeAssistant = null,
  env = process.env,
  fetchImpl = globalThis.fetch,
  now = Date.now,
  logger = console,
} = {}) {
  const cache = new Map();
  const failure = (code, error) => ({ ok: false, code, error });
  const warn = (code) => logger?.warn?.(`[weather] ${code}`);

  async function request(url, code) {
    try {
      const response = await fetchImpl(url.toString(), {
        method: 'GET', signal: AbortSignal.timeout(6000), redirect: 'error',
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) { warn(code); return failure(code, '天气服务暂时不可用，请稍后重试'); }
      return { ok: true, data: await response.json() };
    } catch {
      // Fetch/provider errors may contain coordinates or URLs; never forward their text.
      warn(code);
      return failure(code, '天气服务连接失败或超时，请稍后重试');
    }
  }

  async function geocode(city) {
    const url = new URL('https://geocoding-api.open-meteo.com/v1/search');
    url.search = new URLSearchParams({ name: city, count: '1', language: 'zh', format: 'json' }).toString();
    const response = await request(url, 'GEOCODING_UNAVAILABLE');
    if (!response.ok) return response;
    const place = response.data?.results?.[0];
    const coords = coordinates(place?.latitude, place?.longitude);
    if (!coords) return failure('CITY_NOT_FOUND', '未找到该城市，请提供城市名称');
    const name = cleanText(place.name);
    return {
      ok: true, coords,
      city: /[\u4e00-\u9fff]/u.test(name) ? name.replace(/市$/u, '') : nearestCity(coords) || name || city,
      region: cleanText(place.admin1), country: cleanText(place.country),
    };
  }

  async function resolveLocation(city) {
    if (city) {
      const resolved = await geocode(city);
      return resolved.ok ? { ...resolved, isHome: false, source: 'open_meteo', config: {} } : resolved;
    }
    let config = {};
    if (homeAssistant?.isEnabled?.()) {
      try {
        const response = await homeAssistant.getConfig?.();
        if (response?.ok) config = response.config;
        else warn('HA_CONFIG_UNAVAILABLE');
      } catch { warn('HA_CONFIG_UNAVAILABLE'); }
    }
    const configuredCity = cleanText(env.STACKCHAN_LOCATION_CITY);
    const hasLat = env.STACKCHAN_LOCATION_LAT !== undefined && env.STACKCHAN_LOCATION_LAT !== '';
    const hasLon = env.STACKCHAN_LOCATION_LON !== undefined && env.STACKCHAN_LOCATION_LON !== '';
    let coords = hasLat || hasLon ? coordinates(env.STACKCHAN_LOCATION_LAT, env.STACKCHAN_LOCATION_LON) : null;
    if ((hasLat || hasLon) && !coords) return failure('INVALID_HOME_LOCATION', '家庭位置配置需要有效的纬度和经度');
    coords ||= coordinates(config?.latitude, config?.longitude);
    return {
      ok: true, coords, config, isHome: true,
      city: configuredCity || nearestCity(coords),
      country: cleanText(config?.country), source: hasLat || hasLon || configuredCity ? 'environment' : 'home_assistant',
    };
  }

  async function localWeather(config) {
    if (!homeAssistant?.isEnabled?.()) return null;
    try {
      const listed = await homeAssistant.listDevices({ domain: 'weather', includeSensors: true, limit: 100 });
      const entityId = listed?.devices?.find((item) => !['unknown', 'unavailable', ''].includes(item.state))?.entityId;
      if (!listed?.ok || !entityId) { warn('HA_WEATHER_UNAVAILABLE'); return null; }
      const response = await homeAssistant.getEntityState(entityId);
      const entity = response?.entity;
      if (!response?.ok || !entity || ['unknown', 'unavailable', ''].includes(entity.state)) {
        warn('HA_WEATHER_UNAVAILABLE'); return null;
      }
      const attrs = entity.attributes || {};
      const unit = attrs.temperature_unit || config?.unit_system?.temperature;
      const temperatureC = temperatureToCelsius(attrs.temperature, unit);
      if (temperatureC === null) { warn('HA_TEMPERATURE_UNIT_UNAVAILABLE'); return null; }
      const current = {
        ...condition(entity.state), temperatureC,
        ...optionalNumber('apparentTemperatureC', temperatureToCelsius(attrs.apparent_temperature, unit)),
        ...optionalNumber('humidityPct', attrs.humidity),
        ...optionalNumber('windSpeedKmh', windToKmh(attrs.wind_speed, attrs.wind_speed_unit || config?.unit_system?.wind_speed)),
      };
      let forecast = haForecast(attrs.forecast, unit);
      try {
        const daily = await homeAssistant.getWeatherForecast?.(entityId, { type: 'daily' });
        const normalized = daily?.ok ? haForecast(daily.forecast, unit) : [];
        if (normalized.length >= forecast.length && normalized.length) forecast = normalized;
        else warn('HA_FORECAST_UNAVAILABLE');
      } catch { warn('HA_FORECAST_UNAVAILABLE'); }
      return { current, forecast };
    } catch { warn('HA_WEATHER_UNAVAILABLE'); return null; }
  }

  async function openMeteo(coords, days) {
    const url = new URL('https://api.open-meteo.com/v1/forecast');
    url.search = new URLSearchParams({
      latitude: coords.latitude.toFixed(1), longitude: coords.longitude.toFixed(1),
      current: 'temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m',
      daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max',
      temperature_unit: 'celsius', wind_speed_unit: 'kmh', timezone: 'auto', forecast_days: String(days),
    }).toString();
    const response = await request(url, 'FORECAST_UNAVAILABLE');
    if (!response.ok) return response;
    const data = response.data, current = data?.current, daily = data?.daily;
    const temperatureC = temperatureToCelsius(current?.temperature_2m, 'C');
    const dates = new Set();
    const forecast = Array.isArray(daily?.time) ? daily.time.slice(0, days).flatMap((date, i) => {
      const tempMinC = temperatureToCelsius(daily.temperature_2m_min?.[i], 'C');
      const tempMaxC = temperatureToCelsius(daily.temperature_2m_max?.[i], 'C');
      if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || dates.has(date) || tempMinC === null || tempMaxC === null) return [];
      dates.add(date);
      return [{
        date, ...condition(daily.weather_code?.[i], true), tempMinC, tempMaxC,
        ...optionalNumber('precipitationProbabilityPct', daily.precipitation_probability_max?.[i]),
      }];
    }) : [];
    if (temperatureC === null || forecast.length < days) {
      warn('INCOMPLETE_FORECAST');
      return failure('INCOMPLETE_FORECAST', '天气服务未返回完整实况与多日预报');
    }
    return {
      ok: true,
      current: {
        ...condition(current.weather_code, true), temperatureC,
        ...optionalNumber('apparentTemperatureC', temperatureToCelsius(current.apparent_temperature, 'C')),
        ...optionalNumber('humidityPct', current.relative_humidity_2m),
        ...optionalNumber('windSpeedKmh', windToKmh(current.wind_speed_10m, 'km/h')),
      },
      forecast,
    };
  }

  async function weatherGet({ city, days = 3, ...unused } = {}) {
    if (typeof city !== 'undefined' && typeof city !== 'string') return failure('INVALID_CITY', '城市名称必须为文本');
    if (!Number.isInteger(days) || days < 1 || days > 5 || Object.keys(unused).some((key) => key !== 'relayId')) {
      return failure('INVALID_WEATHER_PARAMS', '仅支持城市名称与 1..5 天的只读天气查询');
    }
    const cleanCity = cleanText(city);
    if (city !== undefined && !cleanCity) return failure('INVALID_CITY', '请提供有效的城市名称，或省略 city 查询家庭天气');
    const key = cleanCity ? `city:${cleanCity.toLowerCase()}` : 'home';
    const cached = cache.get(key);
    if (cached && now() - cached.at < CACHE_TTL_MS && cached.days >= days) {
      return structuredClone({ ...cached.result, forecast: cached.result.forecast.slice(0, days) });
    }
    const resolved = await resolveLocation(cleanCity);
    if (!resolved.ok) return resolved;
    const local = resolved.isHome ? await localWeather(resolved.config) : null;
    let remote = null;
    if (!local || local.forecast.length < days) {
      if (!resolved.coords) {
        if (!resolved.city) return failure('HOME_LOCATION_UNAVAILABLE', '请配置家庭城市或启用 Home Assistant 家庭位置');
        const fallback = await geocode(resolved.city);
        if (!fallback.ok) return fallback;
        resolved.coords = fallback.coords;
        resolved.region = fallback.region;
        resolved.country ||= fallback.country;
      }
      remote = await openMeteo(resolved.coords, days);
      if (!remote.ok) return remote;
    }
    const cityLabel = resolved.city || '所在城市';
    const location = {
      city: cityLabel, label: cityLabel,
      ...(resolved.region ? { region: resolved.region } : {}), ...(resolved.country ? { country: resolved.country } : {}),
      source: resolved.source, isHome: resolved.isHome,
    };
    const result = {
      ok: true, source: local ? (remote ? 'home_assistant+open_meteo' : 'home_assistant') : 'open_meteo',
      location, current: local?.current || remote.current,
      forecast: (remote?.forecast || local.forecast).slice(0, days), fetchedAt: new Date(now()).toISOString(),
    };
    cache.delete(key);
    for (const [cacheKey, entry] of cache) if (now() - entry.at >= CACHE_TTL_MS) cache.delete(cacheKey);
    if (cache.size >= 32) cache.delete(cache.keys().next().value);
    cache.set(key, { at: now(), days, result: structuredClone(result) });
    return result;
  }

  return { weatherGet };
}
