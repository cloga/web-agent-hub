import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const FORBIDDEN_DOMAIN_IMPORT_RE = /(?:require\s*\(\s*['"]|from\s+['"])[^'"]*(?:game[A-Z]|games|werewolf|homework)[^'"]*['"]/g;

function extractStringMatches(source, regex) {
  const out = [];
  for (const match of source.matchAll(regex)) {
    if (match[1]) out.push(match[1]);
  }
  return out;
}

function extractPairLiterals(source) {
  const pairs = [];
  const re = /\{\s*(?:role:\s*['"][^'"]+['"]\s*,\s*)?volcengine:\s*(?:VOLCENGINE_MODERATOR_VOICE|MODERATOR_VOICE|['"]([^'"]+)['"])\s*,\s*azure:\s*(?:AZURE_MODERATOR_VOICE|['"]([^'"]+)['"])\s*\}/g;
  const modVolc = /\b(?:VOLCENGINE_MODERATOR_VOICE|MODERATOR_VOICE)\s*=\s*['"]([^'"]+)['"]/.exec(source)?.[1] || '';
  const modAzure = /\bAZURE_MODERATOR_VOICE\s*=\s*['"]([^'"]+)['"]/.exec(source)?.[1] || '';
  for (const match of source.matchAll(re)) {
    pairs.push({
      volcengine: match[1] || modVolc,
      azure: match[2] || modAzure,
    });
  }
  return pairs;
}

export function verifyCapabilityArchitectureGuardrails(repoRoot) {
  const require = createRequire(import.meta.url);
  const registryPath = path.join(repoRoot, 'api', 'src', 'lib', 'capabilityRegistry.js');
  delete require.cache[registryPath];
  const registry = require(registryPath);
  const gameVoicesPath = path.join(repoRoot, 'api', 'src', 'lib', 'gameVoices.js');
  delete require.cache[gameVoicesPath];
  const gameVoices = require(gameVoicesPath);

  const violations = [];
  const azureCatalogIds = new Set(registry.SPEECH_VOICE_CATALOG.azure.map((v) => v.id));
  const volcCatalogIds = new Set(registry.SPEECH_VOICE_CATALOG.volcengine.map((v) => v.id));

  // 1. SSOT parity: gameVoices, voiceCommands, and werewolfHelpers must stay subsets of capabilityRegistry
  for (const pair of gameVoices.GAME_VOICE_PAIRS) {
    if (!volcCatalogIds.has(pair.volcengine)) {
      violations.push(`api/src/lib/gameVoices.js references Volcengine voice "${pair.volcengine}" missing from capabilityRegistry.js`);
    }
    if (!azureCatalogIds.has(pair.azure)) {
      violations.push(`api/src/lib/gameVoices.js references Azure voice "${pair.azure}" missing from capabilityRegistry.js`);
    }
  }

  const voiceCommandsPath = path.join(repoRoot, 'adapters', 'stackchan-gateway', 'src', 'voiceCommands.mjs');
  const voiceCommandsSrc = fs.readFileSync(voiceCommandsPath, 'utf8');
  for (const id of extractStringMatches(voiceCommandsSrc, /\bid:\s*['"](multi_(?:female|male)_[a-z0-9_]+)['"]/g)) {
    if (!volcCatalogIds.has(id)) {
      violations.push(`adapters/stackchan-gateway/src/voiceCommands.mjs references Volcengine voice "${id}" missing from capabilityRegistry.js`);
    }
  }
  for (const id of extractStringMatches(voiceCommandsSrc, /\bid:\s*['"]([a-z]{2,3}-[A-Z]{2}-[A-Za-z0-9]+Neural)['"]/g)) {
    if (!azureCatalogIds.has(id)) {
      violations.push(`adapters/stackchan-gateway/src/voiceCommands.mjs references Azure voice "${id}" missing from capabilityRegistry.js`);
    }
  }

  const werewolfHelpersPath = path.join(repoRoot, 'adapters', 'stackchan-gateway', 'src', 'werewolfHelpers.mjs');
  const werewolfPairs = extractPairLiterals(fs.readFileSync(werewolfHelpersPath, 'utf8'));
  const apiPairs = gameVoices.GAME_VOICE_PAIRS.map((p) => ({ volcengine: p.volcengine, azure: p.azure }));
  if (JSON.stringify(werewolfPairs) !== JSON.stringify(apiPairs)) {
    violations.push('adapters/stackchan-gateway/src/werewolfHelpers.mjs WEREWOLF_VOICE_PAIRS drifted from api/src/lib/gameVoices.js GAME_VOICE_PAIRS');
  }

  // Web capability vault must consume server catalog rather than hardcoding duplicate Volcengine voice lists
  const vaultWebSrc = fs.readFileSync(path.join(repoRoot, 'web', 'capability-vault.js'), 'utf8');
  const hardcodedWebVoices = extractStringMatches(vaultWebSrc, /['"](multi_(?:female|male)_[a-z0-9_]+_v3_uranus_bigtts)['"]/g);
  if (hardcodedWebVoices.length > 0) {
    violations.push(`web/capability-vault.js must consume catalog from /api/capabilities/keys instead of hardcoding Volcengine voices (${hardcodedWebVoices.length} found)`);
  }

  // 2. Import-direction boundary: generic Hub capability modules must never import domain modules
  const genericDirs = [
    path.join(repoRoot, 'api', 'src', 'lib'),
    path.join(repoRoot, 'api', 'src', 'functions'),
  ];
  let checkedGenericFiles = 0;
  for (const dir of genericDirs) {
    if (!fs.existsSync(dir)) continue;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith('.js')) continue;
      if (!/^(?:capability|speech|vision|volcengineRealtimeProbe)/i.test(ent.name)) continue;
      checkedGenericFiles += 1;
      const rel = path.relative(repoRoot, path.join(dir, ent.name)).replace(/\\/g, '/');
      const src = fs.readFileSync(path.join(dir, ent.name), 'utf8');
      for (const match of src.matchAll(FORBIDDEN_DOMAIN_IMPORT_RE)) {
        violations.push(`${rel}: generic capability module must not import domain module (${match[0]})`);
      }
    }
  }

  // 3. SSRF allowlist parity & Volcengine token blast-radius guardrail
  const endpointsSrc = fs.readFileSync(path.join(repoRoot, 'adapters', 'stackchan-gateway', 'src', 'volcengineEndpoints.mjs'), 'utf8');
  const asrSrc = fs.readFileSync(path.join(repoRoot, 'adapters', 'stackchan-gateway', 'src', 'volcengineStreamingAsr.mjs'), 'utf8');
  const tts3Src = fs.readFileSync(path.join(repoRoot, 'adapters', 'stackchan-gateway', 'src', 'volcengineTts3Ws.mjs'), 'utf8');
  for (const suffix of registry.VOLCENGINE_ALLOWED_HOST_SUFFIXES) {
    if (!endpointsSrc.includes(`'${suffix}'`)) {
      violations.push(`adapters/stackchan-gateway/src/volcengineEndpoints.mjs missing trusted Volcengine host suffix "${suffix}"`);
    }
  }
  if (!/parseTrustedVolcengineRealtimeUrl/.test(asrSrc)) {
    violations.push('adapters/stackchan-gateway/src/volcengineStreamingAsr.mjs must validate realtime endpoints with parseTrustedVolcengineRealtimeUrl');
  }
  if (!/volcengineEndpoints\.mjs/.test(tts3Src)) {
    violations.push('adapters/stackchan-gateway/src/volcengineTts3Ws.mjs must import trusted host validators from ./volcengineEndpoints.mjs');
  }
  const speechFnSrc = fs.readFileSync(path.join(repoRoot, 'api', 'src', 'functions', 'speech.js'), 'utf8');
  if (/requestedProvider\s*===\s*['"]volcengine['"][\s\S]{0,160}caller\.member\?\.role\s*!==\s*['"]owner['"]/.test(speechFnSrc)) {
    violations.push('api/src/functions/speech.js must not allow browser/member sessions (even owner) to mint raw Volcengine API keys');
  }
  if (!/isAuthorizedVolcengineTokenHost/.test(speechFnSrc)) {
    violations.push('api/src/functions/speech.js must authorize Volcengine token hosts via isAuthorizedVolcengineTokenHost');
  }

  // 4. Usage attribution & governance wiring guardrail
  const usageLibPath = path.join(repoRoot, 'api', 'src', 'lib', 'capabilityUsage.js');
  if (!fs.existsSync(usageLibPath)) {
    violations.push('api/src/lib/capabilityUsage.js is missing');
  } else {
    delete require.cache[usageLibPath];
    const usageLib = require(usageLibPath);
    if (typeof usageLib.recordCapabilityUsage !== 'function') {
      violations.push('api/src/lib/capabilityUsage.js must export recordCapabilityUsage');
    }
    if (typeof usageLib.sanitizeUsageEvent !== 'function') {
      violations.push('api/src/lib/capabilityUsage.js must export sanitizeUsageEvent');
    }
  }
  if (!/checkCapabilityRateLimit/.test(speechFnSrc)) {
    violations.push('api/src/functions/speech.js must enforce checkCapabilityRateLimit');
  }
  if (!/recordCapabilityUsageSafe/.test(speechFnSrc)) {
    violations.push('api/src/functions/speech.js must record usage via recordCapabilityUsageSafe');
  }

  // 5. Vision capability registration & governance wiring guardrail
  if (!registry.CAPABILITY_DOMAINS || !registry.CAPABILITY_DOMAINS['vision.analyze']) {
    violations.push('api/src/lib/capabilityRegistry.js must register CAPABILITY_DOMAINS["vision.analyze"]');
  }
  const visionFnPath = path.join(repoRoot, 'api', 'src', 'functions', 'vision.js');
  if (!fs.existsSync(visionFnPath)) {
    violations.push('api/src/functions/vision.js is missing');
  } else {
    const visionFnSrc = fs.readFileSync(visionFnPath, 'utf8');
    if (!/checkCapabilityRateLimit/.test(visionFnSrc)) {
      violations.push('api/src/functions/vision.js must enforce checkCapabilityRateLimit');
    }
    if (!/evaluateCapabilityBudget/.test(visionFnSrc)) {
      violations.push('api/src/functions/vision.js must enforce evaluateCapabilityBudget');
    }
    if (!/recordCapabilityUsageSafe/.test(visionFnSrc)) {
      violations.push('api/src/functions/vision.js must record usage via recordCapabilityUsageSafe');
    }
  }

  if (violations.length > 0) {
    throw new Error(`Capability architecture guardrail failed:\n  - ${violations.join('\n  - ')}`);
  }

  return {
    checkedGenericFiles,
    azureVoices: azureCatalogIds.size,
    volcengineVoices: volcCatalogIds.size,
  };
}
