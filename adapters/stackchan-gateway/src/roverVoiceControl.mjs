import { parseChineseNumber } from './smartSpeakerCommands.mjs';

const gears = [
  { name: '慢速', linear: 0.14, angular: 0.7 },
  { name: '正常', linear: 0.20, angular: 1 },
  { name: '快速', linear: 0.25, angular: 1.2 },
];

export function createLocalRoverClient({
  url = process.env.STACKCHAN_ROVER_CONTROL_URL,
  token = process.env.ROVER_LOCAL_CONTROL_TOKEN,
  hostToken = process.env.HUB_HOST_TOKEN,
  fetchImpl = globalThis.fetch,
} = {}) {
  const match = /^http:\/\/(?:127\.0\.0\.1|localhost):([1-9]\d{0,4})\/?$/i.exec(url);
  const port = Number(match?.[1]);
  const enabled = Boolean(match && port <= 65535 && ![18792, 18793].includes(port)
    && typeof token === 'string' && token && !/\s/u.test(token) && token !== hostToken?.trim());
  async function request(body) {
    if (!enabled) return { ok: false, errorCode: 'ROVER_DISABLED' };
    const wait = body?.action === 'drive' && body.waitForCompletion;
    try {
      const res = await fetchImpl(`http://127.0.0.1:${port}/local/rover/${body ? 'command' : 'health'}`, {
        method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(wait ? 3500 : 1500),
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (res.ok) return await res.json();
    } catch {
      // Never replay a motion or expose transport details to speech.
      return { ok: false, errorCode: 'ROVER_UNREACHABLE' };
    }
    return { ok: false, errorCode: 'ROVER_REJECTED' };
  }
  return {
    enabled, health: () => request(),
    command: (action, payload = {}, { waitForCompletion = true } = {}) =>
      request({ action, payload, ...(action === 'drive' && { waitForCompletion }) }),
  };
}

function intent(cleaned, followUp) {
  const text = cleaned.normalize('NFKC').toLowerCase().replace(/\s+/gu, '')
    .replace(/^(?:请你?|帮我|给我)?(?:让|叫|把|控制)?/u, '').replace(/[吧啊呀啦哦]+$/u, '');
  const prefix = /^(?:微雪)?(?:越野小车|越野车|小车车?|小汽车|waverover|rover)[,:、]*/u;
  const explicit = prefix.test(text);
  const phrase = text.replace(prefix, '').replace(/^(?:请|给我|帮我|再)/u, '');
  if (/^(?:紧急|立即|马上)?(?:停车|刹车|急停|停下?小车|停止小车|停掉小车)$/u.test(text)) return { action: 'stop' };
  if (!explicit && !followUp) return null;
  if (/(?:^|[,:、。])(?:立即|马上|赶紧|快|先|紧急)?(?:停+|停一下|停下来?|停止(?:移动|行驶|前进)?|停车|刹车|急停|别动了?|别走了?|不要动了?|stop)(?:$|[,:、。])/u.test(phrase)) {
    return { action: 'stop' };
  }
  if (/^(?:速度)?(?:快一?点儿?|加速|提速|快些)$/u.test(phrase)) return { action: 'speed', delta: 1 };
  if (/^(?:速度)?(?:慢一?点儿?|减速|慢些)$/u.test(phrase)) return { action: 'speed', delta: -1 };
  if (/^(?:恢复|回到)?(?:正常速度|正常档|中速|标准速度)$/u.test(phrase)) return { action: 'speed', gear: 1 };
  if (/^(?:速度|车速|什么档位|现在多快)$/u.test(phrase)) return { action: 'speed', delta: 0 };
  if (/^(?:状态|电量|还有多少电|剩余电量|电量多少|诊断|在吗|在线吗)$/u.test(phrase)) return { action: 'status' };
  if (/^(?:打开?|关闭?)(?:车|前|大)?灯$/u.test(phrase)) return { action: 'light', on: /开/u.test(phrase) };
  const move = /^(前进|后退|倒车|[往向][前后](?:走|开|移动|退)?|(?:原地)?[向往]?[左右]转|[向往]?[左右]拐|转[向往]?[左右])(?:一下|一点|一点点|一步|半步|(\d+(?:\.\d+)?|[零〇一二两三四五六七八九十百半]+)(厘米|公分|cm|米|m|度|°|秒钟?))?$/u.exec(phrase);
  if (!move) return explicit && /^(?:前进|后退|倒车|[左右]转|[往向][前后左右])/u.test(phrase) ? { action: 'invalid' } : null;
  const [, direction, number, unit] = move;
  const turn = /[左右]/u.test(direction);
  const sign = /[右后倒]/u.test(direction) ? -1 : 1;
  if (!number) return { action: 'drive', turn, sign, durationMs: /一点|半步/u.test(phrase) ? 400 : 1000 };
  const amount = number === '半' ? 0.5 : /^\d/u.test(number) ? Number(number) : parseChineseNumber(number);
  if (!(amount > 0)) return { action: 'invalid' };
  if (unit.startsWith('秒')) return { action: 'drive', turn, sign, durationMs: Math.round(amount * 1000) };
  if (turn !== /度|°/u.test(unit)) return { action: 'invalid' };
  return { action: 'drive', turn, sign, target: /^(?:米|m)$/u.test(unit) ? amount * 100 : amount };
}

function plannedDuration(cmd, gear, calibration) {
  if (cmd.durationMs !== undefined) return cmd.durationMs;
  const rate = cmd.turn ? gear.angular * calibration?.yawDegPerRadSec : gear.linear * 100 * calibration?.linearScale;
  if (!Number.isFinite(rate) || rate <= 0) return null;
  // Invert the rover trapezoid: effective time = duration - min(duration/4, 180).
  const ms = cmd.target * 1000 / rate;
  return Math.round(ms < 180 ? ms : Math.min(ms * 4 / 3, ms + 180));
}

function feedback(result, turn) {
  const data = result?.data;
  if (result?.errorCode === 'ROVER_LOW_BATTERY') return '小车电量不足，已拒绝行驶。';
  if (data?.interrupted) return '小车动作中断，请确认已停车。';
  if (!result?.ok || !data) return '未确认小车动作，请检查并停车。';
  if (turn) return data.yawSource === 'imu' && Number.isFinite(data.measuredYawDeltaDeg)
    ? `惯性传感器实测转动了${Math.abs(data.measuredYawDeltaDeg)}度。` : '动作结束，没有可用的实测转角。';
  return data.distanceSource === 'calibrated_speed_integral' && Number.isFinite(data.estimatedDistanceCm)
    ? `按校准速度估算，行驶了约${data.estimatedDistanceCm}厘米。` : '动作结束，无法估算距离。';
}

export function createRoverVoiceControl({ client = createLocalRoverClient(), now = Date.now } = {}) {
  const devices = new Map();
  let motionSeq = 0;
  function parse(deviceId, cleaned) {
    if (!client.enabled || !deviceId || cleaned.length > 48) return null;
    const parsed = intent(cleaned, devices.get(deviceId)?.until > now());
    return parsed ? { matched: true, command: 'rover', ...parsed } : null;
  }

  async function execute(cmd, { device, signal, speakToDevice }) {
    const state = devices.get(device.id) ?? { gear: 1 };
    const speak = async text => {
      if (!signal?.aborted) await speakToDevice(device, text, { emotion: 'neutral', signal });
      return true;
    };
    if (cmd.action === 'invalid') return speak('小车没有执行，请一次说一个方向和距离或角度。');
    state.until = now() + 20_000;
    devices.set(device.id, state);
    if (cmd.action === 'stop') {
      ++motionSeq;
      const result = await client.command('stop');
      return speak(result?.ok ? '小车已停车。' : '未确认停车，请立即检查小车。');
    }
    if (cmd.action === 'speed') {
      state.gear = cmd.gear ?? Math.max(0, Math.min(2, state.gear + cmd.delta));
      return speak(`小车下一次使用${gears[state.gear].name}档。`);
    }
    if (cmd.action === 'status') {
      const health = await client.health();
      if (!health?.ok || !health.reachable) return speak('小车暂时无法连接。');
      const battery = Number.isFinite(health.batteryPct) ? `电量百分之${health.batteryPct}` : '电量未知';
      return speak(`小车${health.moving ? '正在行驶' : '已停下'}，${battery}。`);
    }
    if (cmd.action === 'light') {
      const result = await client.command('set_led', { brightness: cmd.on ? 255 : 0 });
      return speak(result?.ok ? '已发送车灯指令。' : '车灯指令未确认。');
    }
    const seq = ++motionSeq;
    const gear = gears[state.gear];
    const health = cmd.target ? await client.health() : null;
    if (seq !== motionSeq || signal?.aborted) return true;
    const planned = plannedDuration(cmd, gear, health?.ok ? health.calibration : null);
    if (planned === null) return speak('无法读取小车校准参数，未行驶。');
    if (planned < 50) return speak('动作太短，未行驶。');
    const result = await client.command('drive', {
      velocity: cmd.turn ? 0 : cmd.sign * gear.linear,
      angularVelocity: cmd.turn ? cmd.sign * gear.angular : 0,
      durationMs: Math.min(1500, planned), watchdogTimeoutMs: 500, minBatteryPct: 15,
    });
    if (seq !== motionSeq) return true;
    return speak((planned > 1500 ? '单次最多一秒半。' : '') + feedback(result, cmd.turn));
  }

  return { parse, execute };
}
