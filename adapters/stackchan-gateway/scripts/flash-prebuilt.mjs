#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export function buildEsptoolFlashArgs({ binPath, port, baud = 460800, offset = '0x0', chip = 'esp32s3' } = {}) {
  const cleanBin = String(binPath || '').trim();
  const cleanPort = String(port || '').trim();
  if (!cleanBin) throw new Error('binPath is required.');
  if (!cleanPort) throw new Error('port is required (e.g. COM4 or /dev/ttyACM0).');
  const safeBaud = Math.max(115200, Math.min(2000000, Math.floor(Number(baud) || 460800)));
  const safeOffset = /^0x[0-9a-fA-F]+$/.test(String(offset || '')) ? String(offset) : '0x0';
  const safeChip = /^[a-z0-9_-]{3,20}$/i.test(String(chip || '')) ? String(chip) : 'esp32s3';
  return ['--chip', safeChip, '--port', cleanPort, '--baud', String(safeBaud), 'write_flash', safeOffset, cleanBin];
}

export function formatFlashUsage() {
  return [
    'Usage: node adapters/stackchan-gateway/scripts/flash-prebuilt.mjs --bin <stackchan-merged.bin> --port <COM4|/dev/ttyACM0> [--baud 460800] [--dry-run]',
    '',
    'Flashes a prebuilt StackChan ESP32-S3 merged firmware binary in ~15 seconds without installing ESP-IDF.',
    'Download `stackchan-merged.bin` (initial USB-C flash) and `stackchan-app.bin` (wireless /xiaozhi/ota/) from the',
    '"Build StackChan Firmware" GitHub Actions workflow artifact.',
  ].join('\n');
}

function parseArgs(argv) {
  const opts = { binPath: '', port: '', baud: 460800, dryRun: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--bin' && argv[i + 1]) { opts.binPath = argv[++i]; }
    else if (arg === '--port' && argv[i + 1]) { opts.port = argv[++i]; }
    else if (arg === '--baud' && argv[i + 1]) { opts.baud = Number(argv[++i]); }
  }
  return opts;
}

export function runFlashCli(argv = process.argv.slice(2), { spawnImpl = spawnSync, logger = console } = {}) {
  const opts = parseArgs(argv);
  if (opts.help || (!opts.binPath && !opts.port)) {
    logger.log(formatFlashUsage());
    return 0;
  }
  const resolvedBin = path.resolve(opts.binPath);
  if (!opts.dryRun && !fs.existsSync(resolvedBin)) {
    logger.error(`Firmware file not found: ${resolvedBin}`);
    return 1;
  }
  const args = buildEsptoolFlashArgs({ binPath: resolvedBin, port: opts.port, baud: opts.baud });
  if (opts.dryRun) {
    logger.log(`esptool ${args.join(' ')}`);
    return 0;
  }
  for (const [cmd, prefix] of [['esptool', []], ['esptool.py', []], ['python3', ['-m', 'esptool']], ['python', ['-m', 'esptool']]]) {
    const res = spawnImpl(cmd, [...prefix, ...args], { stdio: 'inherit' });
    if (res?.error?.code === 'ENOENT') continue;
    return res?.status ?? 1;
  }
  logger.error('esptool not found. Install it once via: pip install esptool');
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = runFlashCli();
}
