export function primaryResponseEvidence(segments) {
  const first = segments[0];
  if (!first) return undefined;
  const model = first.model && segments.every((segment) => segment.model === first.model) ? first.model : '';
  const effort = first.effort && segments.every((segment) => segment.effort === first.effort) ? first.effort : '';
  return model || effort ? {
    source: 'primary-assistant-response',
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  } : undefined;
}
