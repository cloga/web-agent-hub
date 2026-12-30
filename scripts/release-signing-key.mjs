#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  generateEd25519Keypair,
  parseEd25519PublicKey,
  resolveTrustedPublicKeys,
  signManifestBytes,
  verifyManifestSignature,
} from '../adapters/shared/releaseSignature.mjs';

const __filename = fileURLToPath(import.meta.url);

function usageText() {
  return [
    'Usage: node scripts/release-signing-key.mjs <mode> [options]',
    '',
    'Modes:',
    '  --generate --out <pem-path> [--force]          Generate an offline Ed25519 keypair (writes 0600 PEM; prints base64 pubkey)',
    '  --pubkey --key-file <pem-path>                 Print base64 public key and keyId for an existing private PEM',
    '  --sign <manifest.json> --key-file <pem-path>   Sign exact manifest.json bytes and write sibling manifest.sig',
    '  --verify <manifest.json> --public-key <b64>    Verify manifest.json against sibling manifest.sig',
    '',
    'Options:',
    '  --sig-file <path>   Override detached signature path (default: <manifest>.sig)',
    '  --json              Emit machine-readable JSON output',
    '  -h, --help          Show this help message',
    '',
  ].join('\n');
}

function defaultSigPath(manifestPath) {
  return manifestPath.endsWith('.json')
    ? `${manifestPath.slice(0, -5)}.sig`
    : `${manifestPath}.sig`;
}

export function runCli(
  argv = process.argv.slice(2),
  { env = process.env, stdout = process.stdout, stderr = process.stderr } = {},
) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      allowPositionals: false,
      options: {
        generate: { type: 'boolean', default: false },
        pubkey: { type: 'boolean', default: false },
        sign: { type: 'string' },
        verify: { type: 'string' },
        out: { type: 'string' },
        force: { type: 'boolean', default: false },
        'key-file': { type: 'string' },
        'public-key': { type: 'string' },
        'sig-file': { type: 'string' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    }));
  } catch (err) {
    stderr.write(`[release-signing-key] ${err.message}\n`);
    return 1;
  }

  if (values.help) {
    stdout.write(usageText());
    return 0;
  }

  const modes = [
    values.generate ? 'generate' : '',
    values.pubkey ? 'pubkey' : '',
    values.sign ? 'sign' : '',
    values.verify ? 'verify' : '',
  ].filter(Boolean);
  if (modes.length !== 1) {
    stderr.write('[release-signing-key] Specify exactly one of --generate, --pubkey, --sign, or --verify.\n');
    return 1;
  }

  const emit = (obj, humanLine) => {
    if (values.json) stdout.write(`${JSON.stringify(obj, null, 2)}\n`);
    else stdout.write(`${humanLine}\n`);
  };

  try {
    if (values.generate) {
      if (!values.out) throw new Error('--generate requires --out <pem-path>');
      const outPath = path.resolve(values.out);
      if (fs.existsSync(outPath) && !values.force) {
        throw new Error(`Refusing to overwrite existing key file: ${outPath} (pass --force to replace)`);
      }
      const kp = generateEd25519Keypair();
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, kp.privateKeyPem, { encoding: 'utf8', mode: 0o600 });
      try { fs.chmodSync(outPath, 0o600); } catch {}
      emit(
        { ok: true, privateKeyPath: outPath, publicKeyBase64: kp.publicKeyBase64, keyId: kp.keyId },
        `[release-signing-key] generated Ed25519 keypair -> ${outPath} (keyId=${kp.keyId}, publicKeyBase64=${kp.publicKeyBase64})`,
      );
      return 0;
    }

    if (values.pubkey) {
      const keyPem = values['key-file']
        ? fs.readFileSync(path.resolve(values['key-file']), 'utf8')
        : String(env.RELEASE_SIGNING_PRIVATE_KEY_PEM || '');
      if (!keyPem.trim()) throw new Error('--pubkey requires --key-file <pem-path> or RELEASE_SIGNING_PRIVATE_KEY_PEM');
      const signed = signManifestBytes(Buffer.from('probe', 'utf8'), keyPem);
      emit(
        { ok: true, publicKeyBase64: signed.publicKeyBase64, keyId: signed.keyId },
        `[release-signing-key] keyId=${signed.keyId} publicKeyBase64=${signed.publicKeyBase64}`,
      );
      return 0;
    }

    if (values.sign) {
      const manifestPath = path.resolve(values.sign);
      const sigPath = path.resolve(values['sig-file'] || defaultSigPath(manifestPath));
      const keyPem = values['key-file']
        ? fs.readFileSync(path.resolve(values['key-file']), 'utf8')
        : String(env.RELEASE_SIGNING_PRIVATE_KEY_PEM || '');
      if (!keyPem.trim()) throw new Error('--sign requires --key-file <pem-path> or RELEASE_SIGNING_PRIVATE_KEY_PEM');
      const manifestBytes = fs.readFileSync(manifestPath);
      const signed = signManifestBytes(manifestBytes, keyPem);
      fs.writeFileSync(sigPath, signed.sigText, 'utf8');
      emit(
        { ok: true, manifestPath, sigPath, keyId: signed.keyId, publicKeyBase64: signed.publicKeyBase64 },
        `[release-signing-key] signed ${manifestPath} -> ${sigPath} (keyId=${signed.keyId})`,
      );
      return 0;
    }

    const manifestPath = path.resolve(values.verify);
    const sigPath = path.resolve(values['sig-file'] || defaultSigPath(manifestPath));
    const keys = resolveTrustedPublicKeys({
      pinnedKeys: [],
      extraKeys: values['public-key'] ? [values['public-key']] : [],
      env,
    });
    if (keys.length === 0) throw new Error('--verify requires --public-key <base64-or-pem> or HUB_RELEASE_PUBLIC_KEYS');
    const manifestBytes = fs.readFileSync(manifestPath);
    const sigText = fs.existsSync(sigPath) ? fs.readFileSync(sigPath, 'utf8') : '';
    const result = verifyManifestSignature(manifestBytes, sigText, keys);
    emit(
      { ...result, manifestPath, sigPath, trustedKeyIds: keys.map((k) => parseEd25519PublicKey(k.base64).keyId) },
      result.ok
        ? `[release-signing-key] PASS: verified ${manifestPath} (keyId=${result.keyId})`
        : `[release-signing-key] FAIL: ${result.reason} (${result.error})`,
    );
    return result.ok ? 0 : 1;
  } catch (err) {
    if (values.json) stdout.write(`${JSON.stringify({ ok: false, error: err.message }, null, 2)}\n`);
    else stderr.write(`[release-signing-key] ${err.message}\n`);
    return 1;
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  process.exitCode = runCli(process.argv.slice(2));
}
