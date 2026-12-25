import fs from 'node:fs';

let cachedHostOsInfo = null;

export function parseLinuxOsDistro(osReleaseText) {
  if (typeof osReleaseText !== 'string' || !osReleaseText) return '';
  const match = osReleaseText.match(/^\s*ID\s*=\s*"?([a-zA-Z0-9._-]+)"?\s*$/m);
  return match ? match[1].toLowerCase().slice(0, 24) : '';
}

export function detectHostOsInfo({ platform = process.platform, readFileSync = fs.readFileSync, useCache = true } = {}) {
  const canCache = useCache && platform === process.platform && readFileSync === fs.readFileSync;
  if (canCache && cachedHostOsInfo) return cachedHostOsInfo;
  const osPlatform = String(platform || '').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 24);
  let osDistro = '';
  if (osPlatform === 'linux') {
    try { osDistro = parseLinuxOsDistro(readFileSync('/etc/os-release', 'utf8')); } catch {}
  }
  const info = {
    ...(osPlatform ? { osPlatform } : {}),
    ...(osDistro ? { osDistro } : {}),
  };
  if (canCache) cachedHostOsInfo = info;
  return info;
}

export function buildGetHostTelemetryTool(bridge, {
  sessionId,
  onTool = null,
} = {}) {
  const sid = String(sessionId || '').trim();
  return {
    name: 'get_host_telemetry',
    description: 'Read exact real-time and offline host telemetry snapshots (lastSeenAt, offlineAgeMs, startedAt, version, bundleSha256, loadSummary, lastKnownLoad, 5-sample loadHistory, 24h lastRecovery disconnect attribution, and recent host anomalies) for accessible hosts without directory compaction. Pass hostId for one host, machineGroupId for all hosts on one physical machine, or omit both to list all accessible hosts.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        hostId: {
          type: 'string',
          description: 'Optional exact hostId (e.g. home-copilot or home-dsh-zhuanmi).',
        },
        machineGroupId: {
          type: 'string',
          description: 'Optional opaque machineGroupId (mg_...) to inspect all hosts on the same physical machine.',
        },
        includeAnomalies: {
          type: 'boolean',
          description: 'Whether to include recent Anomaly Inbox entries for each host (default true).',
        },
        hours: {
          type: 'integer',
          minimum: 1,
          maximum: 168,
          description: 'Lookback window in hours for recent anomalies (default 24, max 168).',
        },
      },
    },
    async execute({ hostId = '', machineGroupId = '', includeAnomalies = true, hours = 24 } = {}) {
      const target = String(hostId || '').trim() || String(machineGroupId || '').trim() || '全部节点';
      if (typeof onTool === 'function') {
        onTool(`查询主机遥测快照（${target}）…`);
      }
      const query = new URLSearchParams({ sessionId: sid });
      if (hostId && String(hostId).trim()) query.set('hostId', String(hostId).trim());
      if (machineGroupId && String(machineGroupId).trim()) query.set('machineGroupId', String(machineGroupId).trim());
      if (includeAnomalies === false) query.set('includeAnomalies', 'false');
      if (Number.isFinite(Number(hours))) query.set('hours', String(Math.round(Number(hours))));

      const res = await bridge._hubApiRequest('GET', `/api/hosts/telemetry?${query.toString()}`, null, { timeoutMs: 12_000 });
      if (!res?.ok || res.data?.ok !== true) {
        return {
          ok: false,
          httpStatus: res?.httpStatus || 500,
          code: res?.code || res?.data?.code || 'HOST_TELEMETRY_FAILED',
          error: res?.error || res?.data?.error || 'Failed to fetch host telemetry.',
        };
      }
      return {
        ...res.data,
        ok: true,
        httpStatus: res.httpStatus,
      };
    },
  };
}
