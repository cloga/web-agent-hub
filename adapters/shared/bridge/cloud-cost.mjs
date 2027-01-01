const PROVIDERS = ['all', 'azure', 'volcengine'];
const DAYS = [14, 30];
const HINTS = {
  FORBIDDEN: '仅 Owner 本人的授权会话可以查询云费用。',
  RATE_LIMITED: '计费接口限流，请稍后再试。',
  AUTH_ERROR: '云端计费鉴权失败，请在网页端检查只读计费权限和配置。',
  COST_TELEMETRY_UNAVAILABLE: '费用遥测暂不可用，请稍后重试或在网页端「工具遥测」查看。',
};

function normalizeDays(value) {
  // Some tool gateways expose the integer enum as strings.
  if (value === 14 || value === '14') return 14;
  if (value === 30 || value === '30') return 30;
  return null;
}

function failure(rawCode, status) {
  let code = rawCode;
  if (status === 403 || status === 401 || code === 'UNAUTHORIZED') code = 'FORBIDDEN';
  else if (status === 429) code = 'RATE_LIMITED';
  else if (code === 'TOKEN_ERROR') code = 'AUTH_ERROR';
  if (typeof code !== 'string' || !Object.hasOwn(HINTS, code)) code = 'COST_TELEMETRY_UNAVAILABLE';
  return { ok: false, code, hint: HINTS[code] };
}

function notConfigured(provider, days) {
  const azure = provider === 'azure';
  return {
    ok: false, configured: false, provider, days, code: 'NOT_CONFIGURED',
    requiredEnvVars: azure
      ? ['AZURE_COST_SUBSCRIPTION_ID', 'AZURE_COST_TENANT_ID', 'AZURE_COST_CLIENT_ID', 'AZURE_COST_CLIENT_SECRET']
      : ['VOLCENGINE_COST_ACCESS_KEY_ID', 'VOLCENGINE_COST_SECRET_ACCESS_KEY'],
    ...(!azure && { vaultKeyId: 'volcengine_billing' }),
    hint: azure
      ? 'Azure 费用未配置。可用服务主体，或使用托管身份并仅设置订阅环境变量。'
      : '火山引擎费用未配置。请在网页端配置计费 Vault 键或使用环境变量。',
  };
}

const numberOrNull = (value) => Number.isFinite(value) ? value : null;
const textOrNull = (value) => typeof value === 'string' ? value : null;

function projectDay(day) {
  return day ? { date: textOrNull(day.date), cost: numberOrNull(day.cost), partial: day.partial === true } : null;
}

function projectProvider(provider, days, data) {
  if (data?.ok !== true) return { provider, days, ...failure(data?.code) };
  if ((data.provider && data.provider !== provider) || data.days !== days) return { provider, days, ...failure() };
  if (data.configured === false) return notConfigured(provider, days);
  const { totals, health } = data;
  if (data.configured !== true || !Number.isFinite(totals?.totalCost) || !textOrNull(data.currency)) {
    return { provider, days, ...failure() };
  }
  return {
    ok: true, configured: true, provider, days, currency: data.currency,
    totals: {
      totalCost: totals.totalCost,
      dailyAverage: numberOrNull(totals.dailyAverage),
      todayCost: numberOrNull(totals.todayCost),
      latestCompleteDay: projectDay(totals.latestCompleteDay),
      projectedMonthlyCost: numberOrNull(totals.projectedMonthlyCost),
      peakDay: projectDay(totals.peakDay),
      dailyBudget: numberOrNull(totals.dailyBudget),
    },
    health: {
      status: textOrNull(health?.status),
      reason: textOrNull(health?.reason),
      baselineDailyCost: numberOrNull(health?.baselineDailyCost),
      ratioToBaseline: numberOrNull(health?.ratioToBaseline),
    },
    topServices: Array.isArray(data.topServices) ? data.topServices.slice(0, 5).map((item) => ({
      service: textOrNull(item?.service), cost: numberOrNull(item?.cost), share: numberOrNull(item?.share),
    })) : [],
    daily: Array.isArray(data.daily) ? data.daily.slice(-days).map(projectDay) : [],
    generatedAt: textOrNull(data.generatedAt),
    cached: data.cached === true,
    stale: data.stale === true,
    cooldownActive: data.cooldownActive === true,
    ...(data.stale && data.refreshError && { refreshError: failure(data.refreshError).code }),
  };
}

export function buildCloudCostTool(bridge, { sessionId, onTool } = {}) {
  return {
    name: 'cloud_cost_get',
    description: '仅 Owner 可用的只读云费用查询：Azure 与火山引擎近 14 或 30 天的费用汇总、日趋势、Top 服务及预算健康态。'
      + '语音仅用 1–2 句自然口语，按云分别简述周期、总费用、币种、主要构成或异常，引导到网页端「工具遥测」看明细。'
      + '滚动周期不是自然月，不跨币种相加。明确注明过期、未配置或失败，严禁复述凭据或编造数字。',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        provider: { type: 'string', enum: PROVIDERS, default: 'all' },
        days: { type: 'integer', enum: DAYS, default: 14 },
        refresh: { type: 'boolean', default: false, description: '请求刷新缓存，仍受冷却时间限制。' },
      },
    },
    async execute(args = {}) {
      const invalid = { ok: false, code: 'INVALID_COST_PARAMS', hint: '仅支持 provider (all/azure/volcengine)、days (14/30) 和布尔值 refresh。' };
      if (!args || typeof args !== 'object' || Array.isArray(args)) return invalid;
      const { provider = 'all', days: rawDays = 14, refresh = false, ...extra } = args;
      const days = normalizeDays(rawDays);
      if (!PROVIDERS.includes(provider) || days === null || typeof refresh !== 'boolean' || Object.keys(extra).length) {
        return invalid;
      }
      if (!sessionId) return failure('FORBIDDEN');
      onTool?.('查询云费用遥测…');
      const query = new URLSearchParams({ sessionId, provider, days: String(days) });
      if (refresh) query.set('refresh', '1');
      const res = await bridge._hubApiRequest('GET', `/api/cost-telemetry?${query}`, null, { timeoutMs: 15_000 });
      const data = res?.data;
      if (!res?.ok || data?.ok !== true) return failure(data?.code || res?.code, res?.httpStatus);
      if (provider !== 'all') return projectProvider(provider, days, data);
      if (data.provider !== 'all' || data.days !== days || !data.providers) return failure();
      return {
        ok: true, provider, days,
        providers: {
          azure: projectProvider('azure', days, data.providers.azure),
          volcengine: projectProvider('volcengine', days, data.providers.volcengine),
        },
      };
    },
  };
}
