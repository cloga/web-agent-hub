// Waveshare WAVE ROVER ESP32 HTTP JSON protocol client (zero dependencies).
// Only uses safe endpoints: T:130 (chassis/battery/IMU), T:13 (cmd_vel drive),
// T:1 (differential stop), T:132 (IO4/IO5 LED PWM), T:3 (OLED text).
// NEVER calls T:405 (which exposes Wi-Fi credentials).

const PRIVATE_IPV4_RE = /^(?:10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|127(?:\.\d{1,3}){3})$/;

export const BATTERY_3S_MIN_V = 9.6;
export const BATTERY_3S_MAX_V = 12.6;

export function assertSafeLanRoverUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error(`Invalid ROVER_BASE_URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'http:') {
    throw new Error(`ROVER_BASE_URL must use http:// on LAN (got ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('ROVER_BASE_URL must not contain credentials');
  }
  const host = parsed.hostname.toLowerCase();
  const isPrivateIp = PRIVATE_IPV4_RE.test(host);
  const isLocalhost = host === 'localhost';
  if (!isPrivateIp && !isLocalhost) {
    throw new Error(`ROVER_BASE_URL host "${host}" is not a private LAN IPv4 or localhost address`);
  }
  const octets = isPrivateIp ? host.split('.').map(Number) : [];
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    throw new Error(`ROVER_BASE_URL has invalid IPv4 octets: ${host}`);
  }
  return `${parsed.protocol}//${parsed.host}`;
}

export function voltageToBatteryPct(voltage) {
  const v = Number(voltage);
  if (!Number.isFinite(v) || v <= 0) return null;
  const pct = ((v - BATTERY_3S_MIN_V) / (BATTERY_3S_MAX_V - BATTERY_3S_MIN_V)) * 100;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

export function clampNumber(value, min, max, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function fahrenheitToCelsius(tempF) {
  const n = Number(tempF);
  if (!Number.isFinite(n)) return null;
  return Math.round(((n - 32) * 5 / 9) * 10) / 10;
}

export function parseTelemetryResponse(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return null;
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const voltage = Number.isFinite(Number(data.v)) ? Math.round(Number(data.v) * 100) / 100 : null;
  const batteryPct = voltageToBatteryPct(voltage);
  const tempC = fahrenheitToCelsius(data.temp);
  return {
    voltage,
    batteryPct,
    leftSpeed: Number.isFinite(Number(data.L)) ? Math.round(Number(data.L) * 1000) / 1000 : 0,
    rightSpeed: Number.isFinite(Number(data.R)) ? Math.round(Number(data.R) * 1000) / 1000 : 0,
    imu: {
      roll: Number.isFinite(Number(data.r)) ? Math.round(Number(data.r) * 10) / 10 : null,
      pitch: Number.isFinite(Number(data.p)) ? Math.round(Number(data.p) * 10) / 10 : null,
      yaw: Number.isFinite(Number(data.y)) ? Math.round(Number(data.y) * 10) / 10 : null,
    },
    tempC,
  };
}

export function createWaveshareRoverClient({ baseUrl, fetchImpl = globalThis.fetch, timeoutMs = 3000 } = {}) {
  const safeBase = assertSafeLanRoverUrl(baseUrl);

  async function sendJsonCommand(payload) {
    const encoded = encodeURIComponent(JSON.stringify(payload));
    const url = `${safeBase}/js?json=${encoded}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(500, Number(timeoutMs) || 3000));
    try {
      const res = await fetchImpl(url, {
        method: 'GET',
        signal: controller.signal,
        headers: { Accept: 'application/json, text/plain' },
      });
      const text = await res.text().catch(() => '');
      if (!res.ok) {
        throw new Error(`Rover HTTP ${res.status}`);
      }
      return text;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    baseUrl: safeBase,
    async fetchTelemetry() {
      const text = await sendJsonCommand({ T: 130 });
      const parsed = parseTelemetryResponse(text);
      if (!parsed) throw new Error('Invalid telemetry JSON from WAVE ROVER');
      return parsed;
    },
    async drive({ velocity = 0, angularVelocity = 0 } = {}) {
      const x = Math.round(clampNumber(velocity, -1.0, 1.0, 0) * 1000) / 1000;
      const z = Math.round(clampNumber(angularVelocity, -2.0, 2.0, 0) * 1000) / 1000;
      await sendJsonCommand({ T: 13, X: x, Z: z });
      return { velocity: x, angularVelocity: z };
    },
    async stop() {
      await sendJsonCommand({ T: 1, L: 0, R: 0 });
      return { stopped: true };
    },
    async setLed({ red = 0, green = 0, blue = 0, brightness = null } = {}) {
      const pwm = brightness !== null && brightness !== undefined
        ? Math.round(clampNumber(brightness, 0, 255, 0))
        : Math.round(clampNumber(Math.max(Number(red) || 0, Number(green) || 0, Number(blue) || 0) * (255 / 168), 0, 255, 0));
      await sendJsonCommand({ T: 132, IO4: pwm, IO5: pwm });
      return { pwm };
    },
    async setOled({ lineNum = 0, text = '' } = {}) {
      const line = Math.round(clampNumber(lineNum, 0, 3, 0));
      const clean = String(text || '').replace(/[\r\n\t]+/g, ' ').slice(0, 24);
      await sendJsonCommand({ T: 3, lineNum: line, Text: clean });
      return { lineNum: line, text: clean };
    },
  };
}
