export const DECISION_TOOL_NAMES = Object.freeze([
  'request_human_decision',
]);

export function buildHumanDecisionTools(bridge, {
  sessionId,
  turnId = '',
  onTool = null,
} = {}) {
  const sid = String(sessionId || '').trim();
  const tid = String(turnId || '').trim();
  return [
    {
      name: 'request_human_decision',
      description: 'Record a pending human decision (such as an L3 PR merge approval bound to an exact head SHA, a design choice, or a host action confirmation) into the user\'s global Decision Inbox ("待你拍板") so it appears with a global badge and one-click action buttons from any session.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'summary'],
        properties: {
          title: {
            type: 'string',
            minLength: 1,
            maxLength: 120,
            description: 'Concise decision title.',
          },
          summary: {
            type: 'string',
            minLength: 1,
            maxLength: 500,
            description: 'One-line context and impact.',
          },
          category: {
            type: 'string',
            enum: ['l3_merge', 'design_choice', 'host_action', 'other'],
            description: 'Decision category.',
          },
          prUrl: {
            type: 'string',
            description: 'Optional GitHub or Azure DevOps PR URL.',
          },
          prNumber: {
            type: 'integer',
            description: 'Optional pull request number.',
          },
          headSha: {
            type: 'string',
            minLength: 7,
            maxLength: 40,
            description: 'Optional exact 7-40 char commit SHA for L3 approvals.',
          },
          options: {
            type: 'array',
            minItems: 1,
            maxItems: 3,
            description: 'Optional 1-3 action button definitions for the Decision Inbox.',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'label'],
              properties: {
                id: { type: 'string', minLength: 1, maxLength: 64 },
                label: { type: 'string', minLength: 1, maxLength: 64 },
                style: { type: 'string', enum: ['primary', 'secondary', 'danger'] },
              },
            },
          },
        },
      },
      async execute(args = {}) {
        const input = args && typeof args === 'object' ? args : {};
        const cleanTitle = String(input.title || '').trim();
        const cleanSummary = String(input.summary || '').trim();
        if (!cleanTitle || !cleanSummary) {
          return { ok: false, error: 'title and summary are required.' };
        }
        if (typeof onTool === 'function') {
          onTool('写入全局「待你拍板」收件箱…');
        }
        const payload = {
          ...input,
          sessionId: sid,
          sourceTurnId: tid,
          title: cleanTitle.slice(0, 120),
          summary: cleanSummary.slice(0, 500),
        };
        const res = await bridge._hubApiRequest('POST', '/api/decisions', payload, { timeoutMs: 10_000 });
        if (!res?.ok || res.data?.ok === false || !res.data?.decision) {
          return {
            ok: false,
            error: res?.error || res?.data?.error || 'Failed to record human decision.',
          };
        }
        return {
          ok: true,
          decisionId: res.data.decision.decisionId || res.data.decision.id,
          status: res.data.decision.status,
          title: res.data.decision.title,
        };
      },
    },
  ];
}
