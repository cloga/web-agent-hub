const target = { deviceId: { type: 'string', minLength: 1, description: 'Required when multiple rovers are online.' } };
const driveFields = {
  velocity: { type: 'number', minimum: -0.5, maximum: 0.5, description: 'm/s. Prefer slow motion at or below 0.25 m/s.' },
  angularVelocity: { type: 'number', minimum: -2, maximum: 2, default: 0, description: 'rad/s' },
  durationMs: { type: 'integer', minimum: 50, maximum: 5000, default: 500 },
  watchdogTimeoutMs: { type: 'integer', minimum: 50, maximum: 500, default: 500 },
  minBatteryPct: { type: 'integer', minimum: 15, maximum: 100, default: 15 },
};
const channel = { type: 'integer', minimum: 0, maximum: 168 };
const ledFields = {
  red: channel, green: channel, blue: channel, brightness: { type: 'integer', minimum: 0, maximum: 255 },
};

function parseArgs(args, fields) {
  if (!args || typeof args !== 'object' || Array.isArray(args)
    || Object.keys(args).some(key => key !== 'deviceId' && !Object.hasOwn(fields, key))) return null;
  const { deviceId, ...payload } = args;
  if (deviceId !== undefined && (typeof deviceId !== 'string' || !deviceId.trim())) return null;
  for (const [key, rule] of Object.entries(fields)) {
    if (!Object.hasOwn(payload, key) && fields === ledFields) continue;
    if (!Object.hasOwn(payload, key)) payload[key] = rule.default;
    const value = payload[key];
    if (!Number.isFinite(value) || value < rule.minimum || value > rule.maximum
      || (rule.type === 'integer' && !Number.isInteger(value))) return null;
  }
  if (fields === ledFields && Object.keys(payload).length !== ('brightness' in payload ? 1 : 3)) return null;
  return { deviceId: deviceId?.trim(), payload };
}

function telemetry(device) {
  const health = device.hardwareReachable === false ? null : device.diagnostics?.hardwareHealth;
  const number = value => Number.isFinite(value) ? value : null;
  const battery = number(health?.battery?.level ?? health?.batteryLevel);
  return {
    ok: true, deviceId: device.deviceId, online: device.online && device.hardwareReachable !== false,
    batteryPct: battery !== null && battery >= 0 && battery <= 100 ? battery : null,
    voltage: number(health?.packVoltageV), tempC: number(health?.tempC),
    moving: typeof health?.moving === 'boolean' ? health.moving : null,
    imu: health?.imu ? {
      roll: number(health.imu.roll), pitch: number(health.imu.pitch), yaw: number(health.imu.yaw),
    } : null,
  };
}

function unconfirmed(action) {
  return {
    ok: false, code: 'ROVER_UNCONFIRMED', error: `Rover ${action} was not confirmed.`, doNotRetry: true,
    hint: 'Do not repeat motion. Use rover_stop and rover_status to verify; check the rover locally if uncertain.',
  };
}

export function buildRoverTools(bridge, {
  sessionId, turnId, member, memberId, executionMode, phaseProfile, signal, lookup, dispatchDeviceCommand, waitForDeviceCommandResult,
}) {
  if (executionMode === 'no_tools') return [];
  const writable = () => member?.role === 'owner' && Boolean(member.memberId)
    && (!memberId || member.memberId === memberId) && phaseProfile !== 'stackchan'
    && (executionMode === 'hitl' || executionMode === 'autopilot');
  let motion = new AbortController();
  const uncertain = new Set();

  async function resolve(deviceId, minBatteryPct) {
    // A cached ACL or battery snapshot must not authorize motion, especially after a human wait.
    lookup.invalidate();
    const listed = await lookup.list().catch(() => null);
    if (!listed?.ok) return { ...unconfirmed('lookup'), error: 'Unable to list accessible rovers.' };
    const matches = listed.devices.filter(d => d?.kind === 'mobile_robot' && d.online === true
      && d.deviceId && (!deviceId || d.deviceId === deviceId));
    if (!matches.length) return { ok: false, error: 'No matching online mobile_robot is accessible.' };
    if (matches.length !== 1) return { ok: false, error: 'Multiple rovers online. Specify deviceId.' };
    const status = telemetry(matches[0]);
    if (minBatteryPct !== undefined && (status.batteryPct === null || status.batteryPct < minBatteryPct)) {
      return { ok: false, error: 'Rover unreachable or battery unknown/below minimum.', doNotRetry: true };
    }
    return status;
  }

  async function dispatch(deviceId, action, payload) {
    const sent = await dispatchDeviceCommand(bridge, { sessionId, deviceId, action, payload }).catch(() => null);
    if (!sent?.ok || !sent.deviceOnline || !sent.commandId) return unconfirmed(action);
    const receipt = await waitForDeviceCommandResult(bridge, {
      sessionId, deviceId, commandId: sent.commandId, timeoutMs: 10_000, signal, lookup,
    }).catch(() => null);
    const result = receipt?.result;
    if (!receipt?.ok || result?.ok !== true || result.commandId !== sent.commandId
      || (result.action && result.action !== action)) return unconfirmed(action);
    return { ok: true, deviceId, action, commandId: sent.commandId };
  }

  async function approveDrive(deviceId, payload, guard) {
    const approvalSignal = signal ? AbortSignal.any([guard, signal]) : guard;
    if (approvalSignal.aborted || typeof bridge.requestWebApproval !== 'function') return false;
    const { velocity, angularVelocity, durationMs, watchdogTimeoutMs, minBatteryPct } = payload;
    const decision = await bridge.requestWebApproval({
      sessionId, turnId, member, executionMode, toolName: 'rover_drive', forcePrompt: true, signal: approvalSignal,
      title: '确认小车物理移动',
      summary: `目标 ${deviceId}：速度 ${velocity} m/s，角速度 ${angularVelocity} rad/s，时长 ${durationMs} ms，`
        + `看门狗 ${watchdogTimeoutMs} ms，最低电量 ${minBatteryPct}%。请确认周围安全。`,
      permissionRequest: { kind: 'custom-tool', toolName: 'rover_drive', args: { deviceId, ...payload } },
    });
    return decision === 'allowed-once' && !approvalSignal.aborted;
  }

  function tool(action, description, fields = {}) {
    const name = `rover_${action}`;
    const write = action === 'drive' || action === 'set_led';
    return {
      name, description, turnBound: write,
      parameters: {
        type: 'object', additionalProperties: false, properties: { ...target, ...fields },
        ...(action === 'drive' ? { required: ['velocity'] } : {}),
      },
      async execute(args = {}) {
        const parsed = parseArgs(args, fields);
        if (!parsed) return { ok: false, code: 'ROVER_INVALID_PARAMS', error: `Invalid ${name} arguments.` };
        if (write && !writable()) return { ok: false, error: 'Writable owner session required.' };
        const { payload } = parsed;
        if (action === 'stop') {
          motion.abort();
          motion = new AbortController();
        }
        const guard = motion.signal;
        const status = await resolve(parsed.deviceId, payload.minBatteryPct);
        if (!status.ok || action === 'status') return status;
        const { deviceId } = status;
        if (action === 'drive') {
          if (uncertain.has(deviceId)) return unconfirmed(action);
          if (!await approveDrive(deviceId, payload, guard)) {
            return { ok: false, error: 'Motion not approved.', requiresHumanApproval: true, doNotRetry: true };
          }
          const fresh = await resolve(deviceId, payload.minBatteryPct);
          if (!fresh.ok) return fresh;
        }
        if (signal?.aborted || (write && !writable()) || (action === 'drive' && guard.aborted)) {
          return { ok: false, error: 'Rover command cancelled.', doNotRetry: true };
        }
        const result = await dispatch(deviceId, action, payload);
        if (action === 'drive' && !result.ok) uncertain.add(deviceId);
        return result;
      },
    };
  }

  const tools = [
    tool('status', 'Read current mobile_robot heartbeat telemetry without issuing commands. Unknown readings are null.'),
    tool('stop', 'Emergency stop an online mobile_robot immediately, without approval. Verify with rover_status.'),
  ];
  if (writable()) tools.push(
    tool('drive', 'Request one approved movement. The watchdog caps continuous motion. Never retry uncertain motion.', driveFields),
    tool('set_led', 'Set rover light using either all three RGB channels or brightness alone.', ledFields),
  );
  return tools;
}
