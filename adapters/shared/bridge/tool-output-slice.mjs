import { createToolOutputSpill } from '../toolOutputSpill.mjs';
import { createToolMetrics, observeSliceSchema } from '../contextFootprint.mjs';

export function createTurnToolContext(sessionId, env = process.env) {
  const enabled = !/^(false|0|off|no)$/i.test(String(env.WEB_AGENT_HUB_TOOL_OUTPUT_SPILL ?? '').trim());
  return {
    spill: enabled ? createToolOutputSpill(sessionId) : null,
    metrics: createToolMetrics(),
    imageHashes: new Set(),
  };
}

export function buildToolOutputSlice({ spill, metrics }) {
  const spec = {
    name: 'read_tool_output_slice',
    description: 'Read this turn’s redacted tool output by UTF-16 offset or literal query. Continue at nextOffsetChars. No shell or file paths.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['spillId'],
      properties: {
        spillId: { type: 'string', pattern: '^spill_[a-f0-9]{32}$' },
        offsetChars: { type: 'integer', minimum: 0, default: 0 },
        limitChars: { type: 'integer', minimum: 1, maximum: 3000, default: 2000 },
        query: { type: 'string', maxLength: 256 },
      },
    },
    execute: (args) => spill.read(args),
  };
  observeSliceSchema(metrics, spec);
  return spec;
}
