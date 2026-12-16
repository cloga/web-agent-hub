const unsupportedKeywords = new Set([
  'uniqueItems', 'contains', 'minContains', 'maxContains', 'unevaluatedItems',
  'patternProperties', 'propertyNames', 'minProperties', 'maxProperties', 'unevaluatedProperties',
]);
const schemaMaps = new Set(['properties', '$defs', 'definitions', 'dependentSchemas', 'dependencies']);
const schemaChildren = new Set([
  'items', 'prefixItems', 'additionalItems', 'additionalProperties',
  'anyOf', 'oneOf', 'allOf', 'not', 'if', 'then', 'else', 'contentSchema',
]);
const dispatchHook = Symbol.for('dsh-web-agent-hub.copilot-tool-schema');

function mapChanged(values, project) {
  const mapped = values.map(project);
  return mapped.every((value, i) => value === values[i]) ? values : mapped;
}

function sanitizeSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return mapChanged(schema, sanitizeSchema);
  // Only recurse into schema positions, never into annotation data or property names.
  const entries = Object.entries(schema);
  const sanitized = [];
  let changed = false;
  for (const [key, value] of entries) {
    if (unsupportedKeywords.has(key)) {
      changed = true;
      continue;
    }
    let child = value;
    if (schemaMaps.has(key) && value && typeof value === 'object' && !Array.isArray(value)) {
      const members = Object.entries(value);
      const mapped = members.map(([name, member]) => [name, sanitizeSchema(member)]);
      if (mapped.some(([, member], i) => member !== members[i][1])) child = Object.fromEntries(mapped);
    } else if (schemaChildren.has(key)) {
      child = sanitizeSchema(value);
    }
    changed ||= child !== value;
    sanitized.push([key, child]);
  }
  return changed ? Object.fromEntries(sanitized) : schema;
}

export function installCopilotToolSchemaSanitizer(ctx) {
  const llm = ctx.get?.('llm') ?? ctx.llm;
  if (typeof llm?.forAdapter !== 'function') {
    ctx.logger?.warn?.('[dsh-web-agent-hub] LLM adapter dispatch hook unavailable; Copilot tool schemas cannot be sanitized.');
    return;
  }
  let hook = llm[dispatchHook];
  if (!hook) {
    const previous = Object.getOwnPropertyDescriptor(llm, 'forAdapter');
    const original = llm.forAdapter;
    // DSH's llm/stream waterfall is read-only. forAdapter runs after tool-history
    // projection, so the copy covers both current and historical declarations.
    function forAdapter(...args) {
      const request = Reflect.apply(original, this, args);
      if (request.provider !== 'github-copilot' || !request.tools?.length) return request;
      const tools = mapChanged(request.tools, (tool) => {
        const parameters = sanitizeSchema(tool.parameters);
        return parameters === tool.parameters ? tool : { ...tool, parameters };
      });
      return tools === request.tools ? request : { ...request, tools };
    }
    hook = { users: 0 };
    Object.defineProperty(llm, 'forAdapter', { configurable: true, writable: true, value: forAdapter });
    Object.defineProperty(llm, dispatchHook, { configurable: true, value: hook });
    hook.restore = () => {
      if (Object.getOwnPropertyDescriptor(llm, 'forAdapter')?.value === forAdapter) {
        if (previous) Object.defineProperty(llm, 'forAdapter', previous);
        else delete llm.forAdapter;
      }
      delete llm[dispatchHook];
    };
  }
  hook.users++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--hook.users === 0) hook.restore();
  };
}
