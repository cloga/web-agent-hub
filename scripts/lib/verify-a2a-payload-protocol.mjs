import fs from 'node:fs';
import path from 'node:path';

const REQUIRED_CORE_FILES = [
  {
    file: 'api/src/lib/a2aPayload.js',
    symbols: ['a2a-payload-v1', 'spillA2aTextPayload', 'buildA2aPayloadMeta', 'readA2aPayloadPage'],
  },
  {
    file: 'api/src/functions/a2aPayloads.js',
    symbols: ['readA2aPayloadPage', 'a2a/payloads/{sessionId}/{artifactId}/page'],
  },
  {
    file: 'adapters/shared/bridge/a2a-payload.mjs',
    symbols: ['a2a-payload-v1', 'buildReadA2aPayloadTool', 'read_a2a_payload'],
  },
  {
    file: 'docs/architecture/a2a-payload-protocol.md',
    symbols: [
      'a2a-payload-v1',
      'spillA2aTextPayload',
      'buildA2aPayloadMeta',
      'readA2aPayloadPage',
      'buildReadA2aPayloadTool',
    ],
  },
];

const A2A_ENDPOINT_FILES = [
  'api/src/lib/superMaster.js',
  'api/src/functions/superMaster.js',
  'api/src/functions/hostReadonlyAsk.js',
  'api/src/functions/hostAction.js',
  'api/src/functions/chiefHandoff.js',
];

const ADAPTER_REGISTRATIONS = [
  { file: 'adapters/shared/policy.mjs', token: 'read_a2a_payload' },
  { file: 'adapters/shared/interactive-wrap.mjs', token: 'read_a2a_payload' },
  { file: 'adapters/copilot-worker/src/releaseBundle.mjs', token: 'adapters/shared/bridge/a2a-payload.mjs' },
];

const LEGACY_SILENT_TRUNCATION_RE = /\bresult\.answer\.trim\(\)\.slice\(\s*0\s*,\s*4000\s*\)/;
const A2A_IMPORT_RE = /require\s*\(\s*['"][^'"]*\/a2aPayload['"]\s*\)/;

function readIfExists(repoRoot, relPath) {
  const full = path.join(repoRoot, relPath);
  if (!fs.existsSync(full) || !fs.lstatSync(full).isFile()) return null;
  return fs.readFileSync(full, 'utf8');
}

export function verifyA2aPayloadProtocol(repoRoot) {
  const violations = [];

  for (const { file, symbols } of REQUIRED_CORE_FILES) {
    const src = readIfExists(repoRoot, file);
    if (src === null) {
      violations.push(`${file}: missing required A2A payload protocol file`);
      continue;
    }
    for (const sym of symbols) {
      if (!src.includes(sym)) {
        violations.push(`${file}: missing canonical protocol symbol "${sym}"`);
      }
    }
  }

  for (const file of A2A_ENDPOINT_FILES) {
    const src = readIfExists(repoRoot, file);
    if (src === null) {
      violations.push(`${file}: missing A2A endpoint file`);
      continue;
    }
    if (!A2A_IMPORT_RE.test(src)) {
      violations.push(`${file}: must import a2aPayload helper`);
    }
    if (LEGACY_SILENT_TRUNCATION_RE.test(src)) {
      violations.push(`${file}: contains legacy silent result.answer.trim().slice(0, 4000) truncation`);
    }
  }

  for (const { file, token } of ADAPTER_REGISTRATIONS) {
    const src = readIfExists(repoRoot, file);
    if (src === null) {
      violations.push(`${file}: missing adapter registration file`);
      continue;
    }
    if (!src.includes(token)) {
      violations.push(`${file}: must register "${token}"`);
    }
  }

  const agentsDoc = readIfExists(repoRoot, 'AGENTS.md');
  if (agentsDoc === null) {
    violations.push('AGENTS.md: missing repository contract file');
  } else {
    for (const token of ['a2a-payload-protocol.md', 'read_a2a_payload']) {
      if (!agentsDoc.includes(token)) {
        violations.push(`AGENTS.md: must document "${token}"`);
      }
    }
  }

  if (violations.length > 0) {
    throw new Error(
      `A2A large payload protocol (a2a-payload-v1) guardrail failed:\n  - ${violations.join('\n  - ')}\n`
      + 'Fix: restore canonical a2a-payload-v1 spill/paging wiring, registrations, and documentation.',
    );
  }

  return {
    coreFiles: REQUIRED_CORE_FILES.length,
    endpoints: A2A_ENDPOINT_FILES.length,
    registrations: ADAPTER_REGISTRATIONS.length,
  };
}
