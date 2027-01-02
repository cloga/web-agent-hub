const sections = ['device_health', 'disconnect_trace', 'session_stats', 'model_routing', 'voice_e2e', 'work_orders_prs'];

export function buildQuickSummaryTool(bridge, { sessionId, signal, onTool }) {
  return {
    name: 'get_quick_summary',
    description: 'Read compact Hub status in ONE call instead of grep/glob/read, session history or diagnostics loops. Choose preset OR combine sections. Check sectionStatus and freshness; unavailable is not zero or passing.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        preset: { type: 'string', enum: [...sections, 'all'] },
        sections: { type: 'array', items: { type: 'string', enum: sections }, minItems: 1, maxItems: sections.length },
        targetSessionId: { type: 'string', description: 'For session_stats; defaults to current session.' },
        turns: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
        windowHours: { type: 'integer', minimum: 1, maximum: 168, default: 24 },
        hostId: { type: 'string', description: 'Host trace filter.' },
        deviceId: { type: 'string' },
        repo: { type: 'string', description: 'Open PR filter: accessible GitHub owner/repo.' },
      },
    },
    async execute(args = {}) {
      const query = new URLSearchParams({ sessionId });
      if (Array.isArray(args.sections)) query.set('sections', args.sections.join(','));
      for (const key of ['preset', 'targetSessionId', 'turns', 'windowHours', 'hostId', 'deviceId', 'repo']) {
        if (args[key] !== undefined) query.set(key, String(args[key]));
      }
      onTool?.('Reading Hub summary');
      const res = await bridge._hubApiRequest('GET', `/api/readonly/quick-summary?${query}`, null, { timeoutMs: 9000, signal });
      return res?.ok && res.data?.ok === true ? res.data
        : { ok: false, httpStatus: res?.httpStatus || 503, code: res?.data?.code || 'QUICK_SUMMARY_UNAVAILABLE' };
    },
  };
}
