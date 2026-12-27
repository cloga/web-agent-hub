#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Surgically disables random idle head swaying in `m5stack/StackChan`
 * `firmware/main/stackchan/modifiers/idle_motion.h` while preserving
 * natural blinking, expressions, speaking animations, and explicit servo motion.
 */
export function patchIdleMotionHeaderSource(source) {
  const text = String(source || '');
  if (!text.includes('class IdleMotionModifier')) {
    throw new Error('Unexpected idle_motion.h: missing class IdleMotionModifier.');
  }
  if (text.includes('STACKCHAN_DISABLE_IDLE_SWAY_PATCHED')) {
    return { changed: false, source: text };
  }
  const re = /(void\s+_update\s*\(\s*Modifiable\s*&\s*stackchan\s*\)\s*override\s*\{)/;
  if (!re.test(text)) {
    throw new Error('Could not locate IdleMotionModifier::_update(Modifiable& stackchan) override.');
  }
  const patched = text.replace(
    re,
    '$1\n        /* STACKCHAN_DISABLE_IDLE_SWAY_PATCHED */\n        (void)stackchan;\n        return;',
  );
  return { changed: true, source: patched };
}

export function patchIdleMotionFile(firmwareDir) {
  const target = path.join(path.resolve(firmwareDir), 'main', 'stackchan', 'modifiers', 'idle_motion.h');
  if (!fs.existsSync(target)) {
    throw new Error(`idle_motion.h not found at ${target}`);
  }
  const raw = fs.readFileSync(target, 'utf8');
  const res = patchIdleMotionHeaderSource(raw);
  if (res.changed) fs.writeFileSync(target, res.source, 'utf8');
  return { target, changed: res.changed };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2] || '.';
  const result = patchIdleMotionFile(dir);
  console.log(`[patch-firmware-idle-motion] ${result.changed ? 'patched' : 'already patched'}: ${result.target}`);
}
