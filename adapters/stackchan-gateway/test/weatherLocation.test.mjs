import test from 'node:test';
import assert from 'node:assert/strict';
import { createWeatherLocation } from '../src/weatherLocation.mjs';
import { createHomeAssistantClient } from '../src/homeAssistant.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';

const LAT = 39.912345;
const LON = 116.412345;
const ENTITY_ID = 'weather.forecast_wo_de_jia';
const CONFIG = {
  latitude: LAT, longitude: LON, location_name: '我的家',
  time_zone: 'Asia/Shanghai', country: 'CN', unit_system: { temperature: '°F', wind_speed: 'mph' },
};
const FORECAST = Array.from({ length: 5 }, (_, i) => ({
  datetime: `2026-12-${27 + i}T00:00:00+08:00`, condition: 'partlycloudy',
  temperature: 26 + i, templow: 14 + i, precipitation_probability: 10,
}));
const STATE = {
  entity_id: ENTITY_ID, state: 'sunny',
  attributes: { temperature: 20, temperature_unit: '°F', wind_speed: 10, wind_speed_unit: 'mph', humidity: 35 },
};
const json = (data, ok = true, status = ok ? 200 : 500) => ({
  ok, status, json: async () => data, text: async () => JSON.stringify(data),
});
function remoteData(days = 5, code = 0) {
  return {
    latitude: LAT, longitude: LON, secret: 'unprojected',
    current: { temperature_2m: 8.25, apparent_temperature: 7.1, relative_humidity_2m: 60, wind_speed_10m: 12, weather_code: code },
    daily: {
      time: FORECAST.slice(0, days).map((item) => item.datetime.slice(0, 10)),
      temperature_2m_min: [1, 2, 3, 4, 5], temperature_2m_max: [9, 10, 11, 12, 13],
      weather_code: Array(days).fill(code), precipitation_probability_max: Array(days).fill(20),
    },
  };
}
function setup({
  state = STATE, forecast = FORECAST, config = CONFIG, configFails = false, forecastFails = false,
  noEntities = false, remote = remoteData(), env = {}, geocodingError = null,
  geocoding = { results: [{ name: '北京', admin1: '北京市', country: '中国', latitude: LAT, longitude: LON }] },
} = {}) {
  const calls = [], logs = [];
  const fetchImpl = async (rawUrl, init) => {
    const url = new URL(rawUrl);
    calls.push({ url, init });
    if (url.hostname === '127.0.0.1') {
      if (url.pathname === '/api/config') return configFails ? json({}, false) : json(config);
      if (url.pathname === '/api/states') return json(noEntities ? [] : [state]);
      if (url.pathname === `/api/states/${ENTITY_ID}`) return json(state);
      if (url.pathname === '/api/services/weather/get_forecasts') {
        return forecastFails ? json({ message: `failed ${LAT} ${LON}` }, false) : json({ service_response: { [ENTITY_ID]: { forecast } } });
      }
    }
    if (url.hostname === 'geocoding-api.open-meteo.com') {
      if (geocodingError) throw geocodingError;
      return json(geocoding);
    }
    if (url.hostname === 'api.open-meteo.com') return json(remote);
    throw new Error(`Unexpected test request: ${rawUrl}`);
  };
  const logger = { warn: (message) => logs.push(message) };
  const homeAssistant = createHomeAssistantClient({ baseUrl: 'http://127.0.0.1:8123', token: 'test-token', fetchImpl, logger });
  const service = createWeatherLocation({ homeAssistant, fetchImpl, env, logger });
  return { service, calls, logs, homeAssistant, fetchImpl };
}
function assertPrivate(value) {
  const serialized = JSON.stringify(value);
  assert.doesNotMatch(serialized, /39\.912345|116\.412345|latitude|longitude|我的家|unprojected|test-token/);
}

test('home weather prefers HA, normalizes 20°F to -6.7°C and mph to km/h, and returns no home coordinates', async () => {
  const { service, calls, logs } = setup();
  const result = await service.weatherGet();
  assert.equal(result.ok, true);
  assert.equal(result.source, 'home_assistant');
  assert.deepEqual(result.location, { city: '北京', label: '北京', country: 'CN', source: 'home_assistant', isHome: true });
  assert.deepEqual(result.current, { condition: 'sunny', conditionZh: '晴', temperatureC: -6.7, humidityPct: 35, windSpeedKmh: 16.1 });
  assert.equal(result.forecast.length, 3);
  assert.equal(result.forecast[0].tempMinC, -10);
  assert.equal(result.forecast[0].tempMaxC, -3.3);
  assert.equal(result.forecast[0].conditionZh, '多云');
  assert.ok(Number.isFinite(Date.parse(result.fetchedAt)));
  assert.equal(calls.some(({ url }) => url.protocol === 'https:'), false);
  const posted = calls.find(({ init }) => init.method === 'POST');
  assert.equal(posted.url.search, '?return_response');
  assert.deepEqual(JSON.parse(posted.init.body), { entity_id: ENTITY_ID, type: 'daily' });
  assertPrivate(result);
  assertPrivate(logs);
});

test('home city label never makes complete HA weather depend on external geocoding', async () => {
  for (const geocodingOptions of [
    {}, { geocodingError: new Error(`unreachable ${LAT} ${LON}`) },
    { geocodingError: new DOMException('timeout', 'TimeoutError') }, { geocoding: { results: [] } },
  ]) {
    const { service, calls, logs } = setup({ env: { STACKCHAN_LOCATION_CITY: '北京' }, ...geocodingOptions });
    const result = await service.weatherGet();
    assert.equal(result.ok, true);
    assert.equal(result.source, 'home_assistant');
    assert.equal(result.location.city, '北京');
    assert.equal(result.location.source, 'environment');
    assert.equal(result.current.temperatureC, -6.7);
    assert.equal(result.forecast.length, 3);
    assert.equal(calls.some(({ url }) => url.protocol === 'https:'), false);
    const callCount = calls.length;
    await service.weatherGet();
    assert.equal(calls.length, callCount);
    assertPrivate(result);
    assertPrivate(logs);
  }
});

test('complete local HA weather needs neither coordinates nor a working config or geocoder', async () => {
  for (const configOptions of [{ config: { country: 'CN' } }, { configFails: true }]) {
    for (const env of [{ STACKCHAN_LOCATION_CITY: '北京' }, {}]) {
      const { service, calls, logs } = setup({ ...configOptions, env, geocodingError: new Error(`offline ${LAT} ${LON}`) });
      const result = await service.weatherGet();
      assert.equal(result.ok, true);
      assert.equal(result.source, 'home_assistant');
      assert.equal(result.location.city, env.STACKCHAN_LOCATION_CITY || '所在城市');
      assert.equal(result.current.temperatureC, -6.7);
      assert.equal(result.forecast.length, 3);
      assert.equal(calls.some(({ url }) => url.protocol === 'https:'), false);
      assertPrivate(result);
      assertPrivate(logs);
    }
  }
});

test('home forecast fallback reuses coarse HA or env coordinates without geocoding the city label', async () => {
  for (const weatherOptions of [{ forecast: FORECAST.slice(0, 1) }, { forecastFails: true }, { noEntities: true }]) {
    for (const coordinateEnv of [{}, { STACKCHAN_LOCATION_LAT: '31.234567', STACKCHAN_LOCATION_LON: '121.512345' }]) {
      const { service, calls, logs } = setup({
        ...weatherOptions, env: { STACKCHAN_LOCATION_CITY: '北京', ...coordinateEnv },
        geocodingError: new Error(`unreachable ${LAT} ${LON}`),
      });
      const result = await service.weatherGet();
      assert.equal(result.ok, true);
      assert.equal(result.source, weatherOptions.noEntities ? 'open_meteo' : 'home_assistant+open_meteo');
      assert.equal(result.location.city, '北京');
      assert.equal(result.forecast.length, 3);
      if (!weatherOptions.noEntities) assert.equal(result.current.temperatureC, -6.7);
      const external = calls.filter(({ url }) => url.protocol === 'https:');
      assert.equal(external.length, 1);
      assert.equal(external[0].url.hostname, 'api.open-meteo.com');
      assert.equal(external[0].url.searchParams.get('latitude'), coordinateEnv.STACKCHAN_LOCATION_LAT ? '31.2' : '39.9');
      assert.equal(external[0].url.searchParams.get('longitude'), coordinateEnv.STACKCHAN_LOCATION_LON ? '121.5' : '116.4');
      assert.doesNotMatch(external[0].url.href, /39\.912345|116\.412345|31\.234567|121\.512345/);
      assertPrivate(result);
      assertPrivate(logs);
    }
  }
});

test('home city geocoding is deferred until local weather needs remote forecasts and coordinates are missing', async () => {
  const { service, calls, logs } = setup({
    config: {}, forecast: FORECAST.slice(0, 1), env: { STACKCHAN_LOCATION_CITY: '北京' },
  });
  const result = await service.weatherGet();
  assert.equal(result.ok, true);
  assert.equal(result.source, 'home_assistant+open_meteo');
  assert.equal(result.current.temperatureC, -6.7);
  assert.deepEqual(calls.map(({ url }) => url.pathname), [
    '/api/config', '/api/states', `/api/states/${ENTITY_ID}`,
    '/api/services/weather/get_forecasts', '/v1/search', '/v1/forecast',
  ]);
  const external = calls.filter(({ url }) => url.protocol === 'https:');
  assert.equal(external[0].url.searchParams.get('name'), '北京');
  assert.equal(external[1].url.searchParams.get('latitude'), '39.9');
  assert.equal(external[1].url.searchParams.get('longitude'), '116.4');
  assertPrivate(result);
  assertPrivate(logs);
});

test('necessary geocoding failures remain explicit and uncached but cannot block a shorter complete HA forecast', async () => {
  for (const [options, code] of [
    [{ geocodingError: new Error(`unreachable ${LAT} ${LON}`) }, 'GEOCODING_UNAVAILABLE'],
    [{ geocodingError: new DOMException('timeout', 'TimeoutError') }, 'GEOCODING_UNAVAILABLE'],
    [{ geocoding: { results: [] } }, 'CITY_NOT_FOUND'],
  ]) {
    const { service, calls, logs } = setup({
      config: {}, forecast: FORECAST.slice(0, 1), env: { STACKCHAN_LOCATION_CITY: '北京' }, ...options,
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await service.weatherGet();
      assert.equal(result.ok, false);
      assert.equal(result.code, code);
      assertPrivate(result);
    }
    assert.equal(calls.filter(({ url }) => url.hostname === 'geocoding-api.open-meteo.com').length, 2);
    assert.equal(calls.some(({ url }) => url.hostname === 'api.open-meteo.com'), false);
    const callCount = calls.length;
    const local = await service.weatherGet({ days: 1 });
    assert.equal(local.ok, true);
    assert.equal(local.source, 'home_assistant');
    assert.equal(local.current.temperatureC, -6.7);
    assert.equal(calls.slice(callCount).some(({ url }) => url.protocol === 'https:'), false);
    assertPrivate(logs);
  }
});

test('weather smart_home_list preserves raw unit and Celsius, not climate targetTemperature', async () => {
  const { homeAssistant } = setup();
  const result = await homeAssistant.listDevices({ domain: 'weather' });
  assert.equal(result.devices[0].temperatureUnit, '°F');
  assert.equal(result.devices[0].temperature, 20);
  assert.equal(result.devices[0].temperatureC, -6.7);
  assert.equal(result.devices[0].humidity, 35);
  assert.equal(Object.hasOwn(result.devices[0], 'targetTemperature'), false);
});

test('missing HA forecasts supplement local current with coarse Open-Meteo forecasts for HA and env coordinates', async () => {
  for (const env of [{}, { STACKCHAN_LOCATION_CITY: '北京', STACKCHAN_LOCATION_LAT: String(LAT), STACKCHAN_LOCATION_LON: String(LON) }]) {
    const { service, calls, logs } = setup({ forecastFails: true, env });
    const result = await service.weatherGet({ days: 5 });
    assert.equal(result.source, 'home_assistant+open_meteo');
    assert.equal(result.current.temperatureC, -6.7);
    assert.equal(result.forecast.length, 5);
    assert.equal(result.forecast[0].tempMaxC, 9);
    const external = calls.filter(({ url }) => url.protocol === 'https:');
    assert.equal(external.length, 1);
    assert.equal(external[0].url.searchParams.get('latitude'), '39.9');
    assert.equal(external[0].url.searchParams.get('longitude'), '116.4');
    assert.equal(external[0].url.searchParams.get('forecast_days'), '5');
    assert.equal(external[0].url.searchParams.get('temperature_unit'), 'celsius');
    assert.equal(external[0].url.searchParams.get('wind_speed_unit'), 'kmh');
    assert.doesNotMatch(external[0].url.href, /39\.912345|116\.412345/);
    assertPrivate(result);
    assertPrivate(logs);
  }
});

test('short HA forecast triggers supplementation; absent or unavailable weather falls back entirely', async () => {
  for (const options of [{ forecast: FORECAST.slice(0, 1) }, { noEntities: true }, { state: { ...STATE, state: 'unavailable' } }]) {
    const { service } = setup(options);
    const result = await service.weatherGet();
    assert.equal(result.ok, true);
    assert.equal(result.source, options.forecast ? 'home_assistant+open_meteo' : 'open_meteo');
    assert.equal(result.forecast.length, 3);
    assertPrivate(result);
  }
});

test('legacy attributes.forecast works when HA rejects return_response and returns changed states only', async () => {
  const { fetchImpl, calls, logs } = setup({ state: { ...STATE, attributes: { ...STATE.attributes, forecast: FORECAST } } });
  const legacyFetch = async (url, init) => {
    if (new URL(url).pathname === '/api/services/weather/get_forecasts') {
      calls.push({ url: new URL(url), init });
      return url.includes('?return_response')
        ? json({ message: 'Service does not support responses. Remove return_response from request.' }, false, 400)
        : json([]);
    }
    return fetchImpl(url, init);
  };
  const legacyHa = createHomeAssistantClient({ baseUrl: 'http://127.0.0.1:8123', token: 'test-token', fetchImpl: legacyFetch });
  const result = await createWeatherLocation({ homeAssistant: legacyHa, fetchImpl: legacyFetch, env: {}, logger: { warn: (text) => logs.push(text) } }).weatherGet();
  assert.equal(result.source, 'home_assistant');
  assert.equal(result.forecast.length, 3);
  assert.deepEqual(calls.filter(({ init }) => init.method === 'POST').map(({ url }) => url.search), ['?return_response', '']);
  assertPrivate(logs);
});

test('specified city bypasses HA, cleans city text, uses HTTPS with a six-second signal and maps WMO codes', async () => {
  const { service, calls } = setup({ remote: remoteData(5, 95) });
  const result = await service.weatherGet({ city: ' 北京\n\u0000 ', days: 2 });
  assert.equal(result.source, 'open_meteo');
  assert.equal(result.location.isHome, false);
  assert.equal(result.current.temperatureC, 8.3);
  assert.equal(result.current.conditionZh, '雷暴');
  assert.equal(result.forecast[0].conditionZh, '雷暴');
  assert.equal(result.forecast.length, 2);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url.searchParams.get('name'), '北京');
  assert.equal(calls[0].url.searchParams.get('language'), 'zh');
  assert.equal(calls[0].url.searchParams.get('count'), '1');
  for (const { url, init } of calls) {
    assert.equal(url.protocol, 'https:');
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.Authorization, undefined);
  }
  assert.equal(calls[1].url.searchParams.get('latitude'), '39.9');
  assertPrivate(result);
});

test('env home city works without HA; coordinates override HA and home labels never expose location_name', async () => {
  const { fetchImpl } = setup();
  const service = createWeatherLocation({ env: { STACKCHAN_LOCATION_CITY: '北京' }, fetchImpl });
  const result = await service.weatherGet();
  assert.equal(result.location.isHome, true);
  assert.equal(result.location.source, 'environment');
  assertPrivate(result);
  const shifted = setup({ env: { STACKCHAN_LOCATION_LAT: '31.234567', STACKCHAN_LOCATION_LON: '121.512345' }, noEntities: true });
  const shanghai = await shifted.service.weatherGet();
  assert.equal(shanghai.location.city, '上海');
  const url = shifted.calls.find(({ url }) => url.hostname === 'api.open-meteo.com').url;
  assert.equal(url.searchParams.get('latitude'), '31.2');
  assert.equal(url.searchParams.get('longitude'), '121.5');
});

test('specified smaller city retains its Chinese name rather than a nearby major-city approximation', async () => {
  const { fetchImpl } = setup();
  const result = await createWeatherLocation({ env: {}, fetchImpl: async (url, init) => {
    if (url.includes('geocoding-api')) return json({ results: [{ name: '廊坊市', latitude: 39.523456, longitude: 116.712345 }] });
    assert.equal(new URL(url).searchParams.get('latitude'), '39.5');
    assert.equal(new URL(url).searchParams.get('longitude'), '116.7');
    return fetchImpl(url, init);
  } }).weatherGet({ city: '廊坊' });
  assert.equal(result.location.city, '廊坊');
});

test('six-second external deadlines and provider failures are explicit and never expose raw errors', async (t) => {
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    assert.equal(ms, 6000);
    return AbortSignal.abort(new DOMException('timeout', 'TimeoutError'));
  });
  const logs = [];
  const service = createWeatherLocation({ env: {}, logger: { warn: (text) => logs.push(text) }, fetchImpl: async (_url, init) => {
    init.signal.throwIfAborted();
  } });
  const result = await service.weatherGet({ city: '北京' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'GEOCODING_UNAVAILABLE');
  assertPrivate(result);
  assertPrivate(logs);
  const missing = await createWeatherLocation({ env: {}, fetchImpl: async () => json({ results: [] }) }).weatherGet({ city: 'unknown' });
  assert.equal(missing.code, 'CITY_NOT_FOUND');
});

test('broken local HA degrades to configured home city without forwarding its precise error', async () => {
  const { fetchImpl } = setup();
  const logs = [];
  const service = createWeatherLocation({
    env: { STACKCHAN_LOCATION_CITY: '北京' }, fetchImpl, logger: { warn: (text) => logs.push(text) },
    homeAssistant: { isEnabled: () => true, getConfig: async () => { throw new Error(`home ${LAT} ${LON}`); }, listDevices: async () => { throw new Error(`home ${LAT}`); } },
  });
  const result = await service.weatherGet();
  assert.equal(result.ok, true);
  assert.equal(result.source, 'open_meteo');
  assertPrivate(result);
  assertPrivate(logs);
});

test('Celsius and m/s are normalized; unknown HA temperature units fall back rather than mislabel Fahrenheit', async () => {
  const metric = setup({ state: { ...STATE, attributes: { temperature: 10.15, temperature_unit: 'C', wind_speed: 2, wind_speed_unit: 'm/s' } } });
  assert.deepEqual((await metric.service.weatherGet()).current, { condition: 'sunny', conditionZh: '晴', temperatureC: 10.2, windSpeedKmh: 7.2 });
  const unknown = setup({ config: { ...CONFIG, unit_system: {} }, state: { ...STATE, attributes: { temperature: 20 } } });
  assert.equal((await unknown.service.weatherGet()).source, 'open_meteo');
});

test('cache expires at ten minutes, slices shorter requests, refetches longer requests and protects cached results', async () => {
  const { fetchImpl, calls } = setup();
  let clock = Date.parse('2026-12-31T00:00:00Z');
  const service = createWeatherLocation({ env: { STACKCHAN_LOCATION_CITY: '北京' }, fetchImpl, now: () => clock });
  const first = await service.weatherGet();
  first.current.temperatureC = 999;
  assert.equal((await service.weatherGet({ days: 1 })).current.temperatureC, 8.3);
  assert.equal(calls.length, 2);
  assert.equal((await service.weatherGet({ days: 5 })).forecast.length, 5);
  assert.equal(calls.length, 4);
  clock += 599_999;
  assert.equal((await service.weatherGet()).forecast.length, 3);
  assert.equal(calls.length, 4);
  clock += 1;
  await service.weatherGet();
  assert.equal(calls.length, 6);
});

test('cache is capped at 32 city/home keys', async () => {
  const { fetchImpl, calls } = setup();
  const service = createWeatherLocation({ env: {}, fetchImpl });
  for (let i = 0; i < 33; i++) await service.weatherGet({ city: `city${i}` });
  assert.equal(calls.length, 66);
  await service.weatherGet({ city: 'city32' });
  assert.equal(calls.length, 66);
  await service.weatherGet({ city: 'city0' });
  assert.equal(calls.length, 68);
});

test('invalid inputs and location metadata fail explicitly; upstream errors never leak precise coordinates or cache failures', async () => {
  const { service, calls } = setup();
  for (const payload of [{ city: 1 }, { city: '\u0000' }, { days: 0 }, { days: 6 }, { days: 1.5 }, { days: '3' }, { latitude: LAT }]) {
    assert.equal((await service.weatherGet(payload)).ok, false);
  }
  assert.equal(calls.length, 0);
  const logs = [];
  let attempts = 0;
  const unavailable = createWeatherLocation({
    env: { STACKCHAN_LOCATION_LAT: String(LAT), STACKCHAN_LOCATION_LON: String(LON) },
    fetchImpl: async () => { attempts++; throw new Error(`precise ${LAT} ${LON}`); },
    logger: { warn: (message) => logs.push(message) },
  });
  const failure = await unavailable.weatherGet();
  assert.equal(failure.ok, false);
  assert.equal(failure.code, 'FORECAST_UNAVAILABLE');
  await unavailable.weatherGet();
  assert.equal(attempts, 2);
  assertPrivate(failure);
  assertPrivate(logs);
  for (const env of [{}, { STACKCHAN_LOCATION_LAT: '91', STACKCHAN_LOCATION_LON: '0' }, { STACKCHAN_LOCATION_LAT: '1' }]) {
    const result = await createWeatherLocation({ env }).weatherGet();
    assert.equal(result.ok, false);
  }
  const incomplete = setup({ noEntities: true, remote: remoteData(1) });
  assert.equal((await incomplete.service.weatherGet()).code, 'INCOMPLETE_FORECAST');
});

test('all defined WMO weather codes have Chinese descriptions, with an explicit unknown fallback', async () => {
  const codes = [0, 1, 2, 3, 45, 48, 51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 71, 73, 75, 77, 80, 81, 82, 85, 86, 95, 96, 99];
  for (const code of codes) {
    const { service } = setup({ remote: remoteData(5, code) });
    const result = await service.weatherGet({ city: '北京' });
    assert.notEqual(result.current.condition, 'unknown', String(code));
    assert.match(result.current.conditionZh, /[\u4e00-\u9fff]/);
  }
  assert.equal((await setup({ remote: remoteData(5, 999) }).service.weatherGet({ city: '北京' })).current.conditionZh, '未知天气');
});

test('authenticated GET /control/weather is read-only and exposes the assembled gateway service', async (t) => {
  const { service } = setup();
  const gateway = createStackChanGateway({
    host: '127.0.0.1', port: 0, lanPresenceProbe: false, controlToken: 'test-control',
    weatherLocation: service, logger: { info() {}, warn() {}, error() {}, log() {} },
  });
  const { port } = await gateway.start();
  t.after(() => gateway.stop());
  const url = `http://127.0.0.1:${port}/control/weather`;
  assert.equal((await fetch(url)).status, 401);
  const headers = { Authorization: 'Bearer test-control' };
  const response = await fetch(`${url}?days=3`, { headers });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal((await response.json()).current.temperatureC, -6.7);
  assert.equal((await fetch(url, { headers, method: 'POST' })).status, 405);
  assert.equal((await fetch(`${url}?days=6`, { headers })).status, 400);
  assert.equal((await gateway.weatherGet()).location.city, '北京');
});
