import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseSkillFrontmatter } from './skillMetadata.mjs';

export const DEFAULT_SKILL_BUDGET_CHARS = 15000;
export const DEFAULT_SKILL_BUDGET_CACHE_TTL_MS = 60_000;

export function expandHomeDir(rawPath, homeDir = os.homedir()) {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  if (s === '~') return homeDir;
  if (s.startsWith('~/') || s.startsWith('~\\')) {
    return path.join(homeDir, s.slice(2));
  }
  return s;
}

/**
 * Resolves skill directories for adapter skill indexing.
 * Includes `<configDir>/skills` (if configured), `~/.copilot/skills`, `~/.agents/skills`, and any
 * extra directories from `skillDirs` (delimited by `path.delimiter`).
 */
export function resolveSkillDirectories({
  skillDirectories = null,
  skillDirs = '',
  configDir = '',
  homeDir = os.homedir(),
  existsSync = fs.existsSync,
} = {}) {
  const candidates = [];
  if (Array.isArray(skillDirectories) && skillDirectories.length > 0) {
    for (const dir of skillDirectories) {
      const expanded = expandHomeDir(dir, homeDir);
      if (expanded) candidates.push(path.resolve(expanded));
    }
  } else {
    if (configDir) {
      candidates.push(path.resolve(expandHomeDir(configDir, homeDir), 'skills'));
    }
    candidates.push(path.resolve(homeDir, '.copilot', 'skills'));
    candidates.push(path.resolve(homeDir, '.agents', 'skills'));
  }

  if (typeof skillDirs === 'string' && skillDirs.trim()) {
    for (const part of skillDirs.split(path.delimiter)) {
      const expanded = expandHomeDir(part, homeDir);
      if (expanded) candidates.push(path.resolve(expanded));
    }
  }

  const seen = new Set();
  const out = [];
  for (const dir of candidates) {
    let canonical = dir;
    try { canonical = fs.realpathSync(dir); } catch { /* Optional directory may not exist. */ }
    const key = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      if (existsSync(dir)) out.push(dir);
    } catch {
      // ignore unreadable paths
    }
  }
  return out;
}

export function scanSkillBudget({
  skillDirectories = [],
  extraSkillDirectories = [],
  budgetChars = DEFAULT_SKILL_BUDGET_CHARS,
} = {}) {
  if (!Number.isFinite(budgetChars) || budgetChars < 0) {
    throw new RangeError('budgetChars must be a non-negative finite number');
  }
  const skills = [];
  const errors = [];
  const visited = new Set();
  const visit = (dir) => {
    try {
      const canonical = fs.realpathSync(dir);
      const key = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
      if (visited.has(key)) return;
      visited.add(key);
      const entries = fs.readdirSync(canonical, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const file = path.join(canonical, entry.name);
        if (entry.isDirectory() || (entry.isSymbolicLink() && fs.statSync(file).isDirectory())) {
          visit(file);
        } else if (entry.name === 'SKILL.md') {
          const meta = parseSkillFrontmatter(fs.readFileSync(file, 'utf8'));
          if (!meta.name || !meta.description) {
            errors.push({ path: file, code: 'INVALID_SKILL_FRONTMATTER' });
          } else {
            skills.push({ ...meta, path: file });
          }
        }
      }
    } catch (err) {
      errors.push({ path: dir, code: err.code || 'SKILL_SCAN_FAILED' });
    }
  };
  for (const dir of [...skillDirectories, ...extraSkillDirectories]) visit(path.resolve(dir));
  const byName = new Map();
  let descriptionChars = 0;
  for (const skill of skills) {
    descriptionChars += skill.description.length;
    const matches = byName.get(skill.name) || [];
    matches.push(skill);
    byName.set(skill.name, matches);
  }
  const duplicates = [];
  let deduplicatedDescriptionChars = 0;
  for (const [name, matches] of byName) {
    deduplicatedDescriptionChars += matches[0].description.length;
    if (matches.length > 1) duplicates.push({ name, count: matches.length, paths: matches.map((skill) => skill.path) });
  }
  return {
    totalSkills: skills.length,
    uniqueSkills: byName.size,
    duplicates,
    descriptionChars,
    deduplicatedDescriptionChars,
    budgetChars,
    exceeded: descriptionChars > budgetChars,
    errors,
  };
}

export function summarizeSkillBudget(budget) {
  if (!budget || typeof budget !== 'object' || !Array.isArray(budget.errors) || budget.errors.length > 0) {
    return null;
  }
  const totalSkills = budget.totalSkills;
  const totalChars = budget.descriptionChars;
  const budgetChars = budget.budgetChars;
  const exceeded = budget.exceeded;
  if (![totalSkills, totalChars, budgetChars].every((value) => Number.isSafeInteger(value) && value >= 0)
    || typeof exceeded !== 'boolean') {
    return null;
  }
  return { totalSkills, totalChars, budgetChars, exceeded };
}

/**
 * Creates a cached, secret-safe skill-budget summary collector for heartbeat telemetry.
 * Never throws so control-plane collection cannot fail host heartbeats.
 */
export function createSkillBudgetSummaryCollector({
  skillDirectories = null,
  skillDirs = '',
  configDir = '',
  homeDir = os.homedir(),
  budgetChars = DEFAULT_SKILL_BUDGET_CHARS,
  ttlMs = DEFAULT_SKILL_BUDGET_CACHE_TTL_MS,
  now = Date.now,
  existsSync = fs.existsSync,
  scan = scanSkillBudget,
} = {}) {
  const safeTtlMs = Number.isFinite(Number(ttlMs)) ? Math.max(0, Math.floor(Number(ttlMs))) : DEFAULT_SKILL_BUDGET_CACHE_TTL_MS;
  let cache = null; // { key, at, summary }
  return () => {
    try {
      const dirs = resolveSkillDirectories({ skillDirectories, skillDirs, configDir, homeDir, existsSync });
      const key = JSON.stringify(dirs);
      const currentMs = now();
      if (safeTtlMs > 0 && cache && cache.key === key && (currentMs - cache.at) < safeTtlMs) {
        return cache.summary ? { ...cache.summary } : null;
      }
      const summary = dirs.length > 0
        ? summarizeSkillBudget(scan({ skillDirectories: dirs, budgetChars }))
        : null;
      if (safeTtlMs > 0) {
        cache = { key, at: currentMs, summary };
      }
      return summary ? { ...summary } : null;
    } catch {
      return null;
    }
  };
}
