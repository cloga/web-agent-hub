export function normalizeSpeakerVolume(raw) {
  if (typeof raw !== 'number' && (typeof raw !== 'string' || !raw.trim())) return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 100) return null;
  if (value === 0) return typeof raw === 'number' || /^0+(?:\.0+)?$/.test(raw.trim()) ? 0 : null;
  return Math.round(value) || null;
}
