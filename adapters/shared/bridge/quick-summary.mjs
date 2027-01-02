const sections = ['device_health', 'disconnect_trace', 'session_stats', 'model_routing', 'voice_e2e', 'work_orders_prs'];

export function buildQuickSummaryTool(bridge, { sessionId, turnId, signal, onTool }) {
  return {
    name: 'get_quick_summary',
    description: 'Read Hub status in ONE call. Choose preset OR sections. Use work_orders_prs directly for progress, blocked lists (limit 20), one order or PR/CI, not Chief or web approval. Check sectionStatus and freshness; unavailable is not passing. Stop on VOICEPRINT_REQUIRED.',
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
        repo: { type: 'string', description: 'PR filter: accessible GitHub owner/repo.' },
        workOrderStatus: { type: 'string', enum: ['all', 'active', 'pending', 'blocked', 'closed'] },
        workOrderId: { type: 'string', pattern: '^[\\w.-]{1,80}$', description: 'Exact order summary.' },
        query: { type: 'string', minLength: 1, maxLength: 64, description: 'Order ID, title, repository or PR number.' },
        limit: { type: 'integer', minimum: 1, maximum: 20, default: 10 },
        prState: { type: 'string', enum: ['open', 'closed', 'all'], default: 'open' },
        prNumber: { type: 'integer', minimum: 1, maximum: 999999 },
        includeDetails: { type: 'boolean', description: 'Include redacted order and PR titles even without filters.' },
      },
    },
    async execute(args = {}) {
      const query = new URLSearchParams({ sessionId });
      if (Array.isArray(args.sections)) query.set('sections', args.sections.join(','));
      for (const key of ['preset', 'targetSessionId', 'turns', 'windowHours', 'hostId', 'deviceId', 'repo',
        'workOrderStatus', 'workOrderId', 'query', 'limit', 'prState', 'prNumber']) {
        if (args[key] !== undefined) query.set(key, String(args[key]));
      }
      if (args.includeDetails === true) query.set('includeDetails', '1');
      if (turnId && (args.preset === 'work_orders_prs' || args.preset === 'all'
        || (Array.isArray(args.sections) && args.sections.includes('work_orders_prs')))) {
        query.set('sourceTurnId', turnId);
      }
      onTool?.('Reading Hub summary');
      const res = await bridge._hubApiRequest('GET', `/api/readonly/quick-summary?${query}`, null, { timeoutMs: 9000, signal });
      return res?.ok && res.data?.ok === true ? res.data
        : { ok: false, httpStatus: res?.httpStatus || 503, code: res?.data?.code || 'QUICK_SUMMARY_UNAVAILABLE' };
    },
  };
}
