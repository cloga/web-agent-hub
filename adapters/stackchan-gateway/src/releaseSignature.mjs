import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Phase 1 ships with no compiled-in key so the live unsigned fleet is not locked
// out before the private deploy repo provisions its offline Ed25519 signing key.
// Phase 2 pins the 32-byte raw Base64 public key(s) here so verification cannot
// be disabled by a remote manifest or environment variable.
export const PINNED_RELEASE_PUBLIC_KEYS = Object.freeze([]);

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const KEY_ID_RE = /^[a-f0-9]{16}$/;
const SIG_MAX_BYTES = 4 * 1024;
const MANIFEST_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
const DEFAULT_PRUNE_DELAY_MS = 60_000;

function decodeStrictBase64(text, expectedBytes, label) {
  const clean = String(text || '').trim();
  if (!clean || /\s/.test(clean)) {
    throw new Error(`Invalid ${label}: expected canonical base64`);
  }
  const buf = Buffer.from(clean, 'base64');
  if (buf.length !== expectedBytes || buf.toString('base64') !== clean) {
    throw new Error(`Invalid ${label}: expected ${expectedBytes}-byte base64 value`);
  }
  return buf;
}

export function parseEd25519PublicKey(input) {
  const text = String(input || '').trim().replace(/\\n/g, '\n');
  if (!text) throw new Error('Ed25519 public key is empty');
  let keyObject;
  let raw;
  if (text.includes('-----BEGIN PUBLIC KEY-----')) {
    try {
      keyObject = crypto.createPublicKey(text);
    } catch (err) {
      throw new Error(`Invalid Ed25519 PEM public key: ${err?.message || err}`);
    }
    if (keyObject.type !== 'public' || keyObject.asymmetricKeyType !== 'ed25519') {
      throw new Error(`Expected Ed25519 public key, got ${keyObject.asymmetricKeyType || keyObject.type}`);
    }
    const der = keyObject.export({ type: 'spki', format: 'der' });
    if (der.length !== 44 || !der.subarray(0, 12).equals(ED25519_SPKI_PREFIX)) {
      throw new Error('Unexpected Ed25519 SPKI DER layout');
    }
    raw = Buffer.from(der.subarray(12));
  } else {
    raw = decodeStrictBase64(text, 32, 'Ed25519 public key');
    const der = Buffer.concat([ED25519_SPKI_PREFIX, raw]);
    keyObject = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
  }
  const base64 = raw.toString('base64');
  const keyId = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16);
  return Object.freeze({ keyObject, raw, base64, keyId });
}

export function parseEd25519PrivateKey(pem) {
  const text = String(pem || '').trim().replace(/\\n/g, '\n');
  if (!text) {
    throw new Error('Ed25519 private key must be a PKCS#8 PEM string');
  }
  let keyObject;
  try {
    keyObject = crypto.createPrivateKey(text);
  } catch (err) {
    throw new Error(`Invalid Ed25519 private key: ${err?.message || err}`);
  }
  if (keyObject.type !== 'private' || keyObject.asymmetricKeyType !== 'ed25519') {
    throw new Error(`Expected Ed25519 private key, got ${keyObject.asymmetricKeyType || keyObject.type}`);
  }
  const pubPem = crypto.createPublicKey(keyObject).export({ type: 'spki', format: 'pem' });
  const pub = parseEd25519PublicKey(pubPem);
  return { keyObject, publicKey: pub };
}

export function generateEd25519Keypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' });
  const parsed = parseEd25519PublicKey(publicKeyPem);
  return {
    privateKeyPem,
    publicKeyPem,
    publicKeyBase64: parsed.base64,
    keyId: parsed.keyId,
  };
}

function splitKeyInput(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value.flatMap(splitKeyInput);
  const text = String(value).trim();
  if (!text) return [];
  if (text.includes('-----BEGIN PUBLIC KEY-----')) return [text];
  return text.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
}

export function resolveTrustedPublicKeys({
  pinnedKeys = PINNED_RELEASE_PUBLIC_KEYS,
  extraKeys = null,
  env = process.env,
} = {}) {
  const envKeys = env ? [env.HUB_RELEASE_PUBLIC_KEYS, env.RELEASE_PUBLIC_KEY] : [];
  const rawList = [...splitKeyInput(pinnedKeys), ...splitKeyInput(extraKeys), ...envKeys.flatMap(splitKeyInput)];
  const byBase64 = new Map();
  for (const entry of rawList) {
    const parsed = parseEd25519PublicKey(entry);
    if (!byBase64.has(parsed.base64)) byBase64.set(parsed.base64, parsed);
  }
  return Object.freeze(Array.from(byBase64.values()));
}

export function signManifestBytes(manifestBytes, privateKeyPem) {
  const data = Buffer.isBuffer(manifestBytes) ? manifestBytes : Buffer.from(manifestBytes, 'utf8');
  if (data.length === 0 || data.length > MANIFEST_MAX_BYTES) {
    throw new Error('Manifest bytes must be non-empty and within size limit');
  }
  const { keyObject, publicKey } = parseEd25519PrivateKey(privateKeyPem);
  const sigBuf = crypto.sign(null, data, keyObject);
  const sigBase64 = sigBuf.toString('base64');
  const envelope = { v: 1, alg: 'ed25519', keyId: publicKey.keyId, sig: sigBase64 };
  return {
    sigText: `${JSON.stringify(envelope)}\n`,
    sigBase64,
    keyId: publicKey.keyId,
    publicKeyBase64: publicKey.base64,
  };
}

function parseSignaturePayload(sigText) {
  const raw = String(sigText || '').trim();
  if (!raw) return { ok: false, reason: 'signature-missing', error: 'Manifest signature is missing or empty' };
  if (Buffer.byteLength(raw, 'utf8') > SIG_MAX_BYTES) {
    return { ok: false, reason: 'signature-invalid', error: 'Manifest signature exceeds maximum size' };
  }
  if (raw.startsWith('{')) {
    let obj;
    try {
      obj = JSON.parse(raw);
    } catch {
      return { ok: false, reason: 'signature-invalid', error: 'Manifest signature JSON is malformed' };
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj) || obj.v !== 1 || obj.alg !== 'ed25519') {
      return { ok: false, reason: 'signature-invalid', error: 'Unsupported manifest signature envelope' };
    }
    const keyId = typeof obj.keyId === 'string' ? obj.keyId.trim().toLowerCase() : '';
    if (keyId && !KEY_ID_RE.test(keyId)) {
      return { ok: false, reason: 'signature-invalid', error: 'Manifest signature keyId is invalid' };
    }
    try {
      const sigBuf = decodeStrictBase64(obj.sig, 64, 'Ed25519 signature');
      return { ok: true, sigBuf, keyId };
    } catch (err) {
      return { ok: false, reason: 'signature-invalid', error: err.message };
    }
  }
  try {
    const sigBuf = decodeStrictBase64(raw, 64, 'Ed25519 signature');
    return { ok: true, sigBuf, keyId: '' };
  } catch (err) {
    return { ok: false, reason: 'signature-invalid', error: err.message };
  }
}

export function verifyManifestSignature(manifestBytes, sigText, trustedKeys = []) {
  const keys = Array.isArray(trustedKeys) ? trustedKeys.map((k) => (k?.keyObject ? k : parseEd25519PublicKey(k))) : [];
  if (keys.length === 0) {
    return { ok: true, verified: false, status: 'unpinned', keyId: '' };
  }
  const data = Buffer.isBuffer(manifestBytes) ? manifestBytes : Buffer.from(manifestBytes, 'utf8');
  if (data.length === 0 || data.length > MANIFEST_MAX_BYTES) {
    return { ok: false, verified: false, status: 'signature-invalid', reason: 'signature-invalid', error: 'Invalid manifest payload size' };
  }
  const parsed = parseSignaturePayload(sigText);
  if (!parsed.ok) {
    return { ok: false, verified: false, status: parsed.reason, reason: parsed.reason, error: parsed.error };
  }
  const candidates = parsed.keyId ? keys.filter((k) => k.keyId === parsed.keyId) : keys;
  if (candidates.length === 0) {
    return {
      ok: false,
      verified: false,
      status: 'unknown-key',
      reason: 'unknown-key',
      error: `Signature keyId ${parsed.keyId} is not in trusted keyset`,
    };
  }
  for (const key of candidates) {
    if (crypto.verify(null, data, key.keyObject, parsed.sigBuf)) {
      return { ok: true, verified: true, status: 'verified', keyId: key.keyId, publicKeyBase64: key.base64 };
    }
  }
  return {
    ok: false,
    verified: false,
    status: 'signature-invalid',
    reason: 'signature-invalid',
    error: 'Ed25519 signature verification failed',
  };
}

export function normalizeReleaseSeq(value) {
  if (value === undefined || value === null) return 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return null;
  return value;
}

export function nextMonotonicSeq(previousSeq = 0, nowMs = Date.now()) {
  const prev = normalizeReleaseSeq(previousSeq) || 0;
  const now = Number.isFinite(nowMs) && nowMs > 0 ? Math.floor(nowMs) : Date.now();
  return Math.max(now, prev + 1);
}

export function evaluateReleaseSeq({ remoteSeq, remoteSha = '', acceptedSeq = 0, activeSha = '' } = {}) {
  const hasRemote = remoteSeq !== undefined && remoteSeq !== null;
  const parsedRemote = hasRemote ? normalizeReleaseSeq(remoteSeq) : 0;
  if (hasRemote && parsedRemote === null) {
    return { ok: false, reason: 'invalid-seq', error: `Invalid manifest seq: ${JSON.stringify(remoteSeq)}` };
  }
  const prev = normalizeReleaseSeq(acceptedSeq) || 0;
  const normRemoteSha = String(remoteSha || '').trim().toLowerCase();
  const normActiveSha = String(activeSha || '').trim().toLowerCase();
  const sameSha = Boolean(normRemoteSha && normActiveSha && normRemoteSha === normActiveSha);
  if (prev > 0) {
    if (!parsedRemote) {
      return {
        ok: false,
        reason: 'rollback-detected',
        error: `Manifest missing seq after acceptedSeq=${prev} was established`,
      };
    }
    if (sameSha) {
      if (parsedRemote < prev) {
        return {
          ok: false,
          reason: 'rollback-detected',
          error: `Manifest seq ${parsedRemote} regressed below acceptedSeq ${prev}`,
        };
      }
      return { ok: true, seq: parsedRemote, sameSha: true };
    }
    if (parsedRemote <= prev) {
      return {
        ok: false,
        reason: 'rollback-detected',
        error: `Manifest seq ${parsedRemote} is not greater than acceptedSeq ${prev}`,
      };
    }
    return { ok: true, seq: parsedRemote, sameSha: false };
  }
  return { ok: true, seq: parsedRemote, sameSha };
}

export function resolveSignatureUrl(manifestUrl) {
  const url = new URL(String(manifestUrl));
  url.search = '';
  url.hash = '';
  url.pathname = url.pathname.endsWith('.json')
    ? `${url.pathname.slice(0, -5)}.sig`
    : `${url.pathname}.sig`;
  return url.toString();
}

export function stripCacheBustQuery(manifestUrl) {
  try {
    const url = new URL(String(manifestUrl));
    url.searchParams.delete('_t');
    return url.toString();
  } catch {
    return String(manifestUrl || '');
  }
}

function readHeader(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return String(headers.get(name) || '').trim();
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return String(v || '').trim();
  }
  return '';
}

async function fetchWithAbort(fetchImpl, url, { headers = {}, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS } = {}) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller && timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;
  timer?.unref?.();
  try {
    return await fetchImpl(url, {
      ...(controller ? { signal: controller.signal } : {}),
      headers,
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function fetchSignedManifest({
  fetchImpl,
  manifestUrl,
  etag = '',
  trustedKeys = [],
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
} = {}) {
  if (typeof fetchImpl !== 'function' || !manifestUrl) {
    return { ok: false, reason: 'manifest-url-missing', error: 'Manifest URL or fetch implementation missing' };
  }
  const cleanUrl = stripCacheBustQuery(manifestUrl);
  const headers = {
    Accept: 'application/json',
    'Cache-Control': 'no-cache',
    ...(etag ? { 'If-None-Match': String(etag).trim() } : {}),
  };
  let res;
  try {
    res = await fetchWithAbort(fetchImpl, cleanUrl, { headers, timeoutMs });
  } catch (err) {
    return { ok: false, reason: 'manifest-fetch-failed', error: err?.message || String(err) };
  }
  if (!res) {
    return { ok: false, reason: 'manifest-fetch-failed', error: 'Empty response fetching manifest' };
  }
  const nextEtag = readHeader(res.headers, 'etag');
  if (res.status === 304) {
    return { ok: true, notModified: true, etag: nextEtag || String(etag || '').trim(), signature: null };
  }
  if (!res.ok) {
    return { ok: false, httpStatus: res.status || 0, reason: 'manifest-fetch-failed', error: `HTTP ${res.status || 'ERR'} fetching ${cleanUrl}` };
  }

  let rawBytes = null;
  let manifest = null;
  if (trustedKeys.length > 0) {
    if (typeof res.arrayBuffer === 'function') rawBytes = Buffer.from(await res.arrayBuffer());
    else if (typeof res.text === 'function') rawBytes = Buffer.from(await res.text(), 'utf8');
    else return { ok: false, status: 'signature-invalid', reason: 'signature-invalid', error: 'Raw manifest bytes unavailable for Ed25519 verification' };
  } else if (typeof res.text === 'function') {
    rawBytes = Buffer.from(await res.text(), 'utf8');
  } else if (typeof res.json === 'function') {
    manifest = await res.json();
    rawBytes = Buffer.from(JSON.stringify(manifest), 'utf8');
  } else if (typeof res.arrayBuffer === 'function') {
    rawBytes = Buffer.from(await res.arrayBuffer());
  } else {
    return { ok: false, reason: 'invalid-manifest', error: 'Manifest response body unreadable' };
  }
  if (rawBytes.length === 0 || rawBytes.length > MANIFEST_MAX_BYTES) {
    return { ok: false, reason: 'invalid-manifest', error: 'Manifest payload is empty or exceeds maximum size' };
  }

  let signature = { ok: true, verified: false, status: 'unpinned', keyId: '' };
  if (trustedKeys.length > 0) {
    const sigUrl = resolveSignatureUrl(cleanUrl);
    let sigRes;
    try {
      sigRes = await fetchWithAbort(fetchImpl, sigUrl, {
        headers: { Accept: 'application/json, text/plain', 'Cache-Control': 'no-cache' },
        timeoutMs,
      });
    } catch (err) {
      return { ok: false, reason: 'signature-fetch-failed', error: err?.message || String(err) };
    }
    if (!sigRes || sigRes.status === 404 || sigRes.status === 410) {
      return { ok: false, status: 'signature-missing', reason: 'signature-missing', error: `Manifest signature not found at ${sigUrl}` };
    }
    if (!sigRes.ok) {
      return { ok: false, httpStatus: sigRes.status || 0, reason: 'signature-fetch-failed', error: `HTTP ${sigRes.status} fetching ${sigUrl}` };
    }
    const sigText = typeof sigRes.text === 'function'
      ? await sigRes.text()
      : Buffer.from(await sigRes.arrayBuffer()).toString('utf8');
    signature = verifyManifestSignature(rawBytes, sigText, trustedKeys);
    if (!signature.ok) return signature;
  }

  if (manifest === null) {
    try {
      manifest = JSON.parse(rawBytes.toString('utf8'));
    } catch (err) {
      return { ok: false, reason: 'invalid-manifest', error: `Manifest JSON parse failed: ${err?.message || err}` };
    }
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, reason: 'invalid-manifest', error: 'Manifest root must be a JSON object' };
  }
  return { ok: true, notModified: false, manifest, rawBytes, etag: nextEtag, signature };
}

export async function pollReleaseManifest({
  fetchImpl,
  manifestUrl,
  etag = '',
  trustedKeys = [],
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  acceptedSeq = 0,
  resolveActiveSha = () => '',
  expectedFormat = '',
} = {}) {
  const fetched = await fetchSignedManifest({ fetchImpl, manifestUrl, etag, trustedKeys, timeoutMs });
  if (!fetched.ok) return fetched;
  if (fetched.notModified) return fetched;
  const manifest = fetched.manifest;
  if (expectedFormat && manifest.format !== expectedFormat) {
    return { ok: false, reason: 'invalid-manifest', error: `Invalid manifest format: ${manifest.format}` };
  }
  const remoteSha = String(manifest.sha256 || '').trim().toLowerCase();
  const activeSha = String(resolveActiveSha(manifest, remoteSha) || '').trim().toLowerCase();
  const seqCheck = evaluateReleaseSeq({ remoteSeq: manifest.seq, remoteSha, acceptedSeq, activeSha });
  if (!seqCheck.ok) {
    return {
      ok: false,
      reason: seqCheck.reason,
      error: seqCheck.error,
      manifest,
      signature: fetched.signature,
    };
  }
  return { ...fetched, remoteSha, seqCheck };
}

export function readSigningPrivateKey({ signingKeyPem = '', signingKeyFile = '', env = process.env } = {}) {
  const inline = String(signingKeyPem || env?.RELEASE_SIGNING_PRIVATE_KEY_PEM || '').trim();
  if (inline) return inline;
  const filePath = String(signingKeyFile || env?.RELEASE_SIGNING_PRIVATE_KEY_FILE || '').trim();
  if (!filePath) return '';
  return fs.readFileSync(path.resolve(filePath), 'utf8');
}

export function writeSignedReleaseManifest({
  outDir,
  manifest,
  signingKeyPem = '',
  signingKeyFile = '',
  requireSignature = false,
  env = process.env,
} = {}) {
  const requireFlag = Boolean(requireSignature || /^(?:1|true|yes)$/i.test(String(env?.RELEASE_REQUIRE_SIGNATURE || '').trim()));
  const pem = readSigningPrivateKey({ signingKeyPem, signingKeyFile, env });
  if (requireFlag && !pem) {
    throw new Error('Release signature required (--require-signature / RELEASE_REQUIRE_SIGNATURE) but no Ed25519 private key was provided');
  }
  fs.mkdirSync(outDir, { recursive: true });
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(outDir, 'manifest.json'), manifestBytes);
  const sigPath = path.join(outDir, 'manifest.sig');
  if (pem) {
    const signature = signManifestBytes(manifestBytes, pem);
    fs.writeFileSync(sigPath, signature.sigText, 'utf8');
    return { manifest, manifestBytes, signature };
  }
  try {
    if (fs.existsSync(sigPath)) fs.unlinkSync(sigPath);
  } catch {
    // ignore stale signature cleanup errors
  }
  return { manifest, manifestBytes, signature: null };
}

export function scheduleDelayedReleasePrune({
  releasesDir,
  keepDirs = [],
  getKeepDirs = null,
  delayMs = DEFAULT_PRUNE_DELAY_MS,
  maxKeep = 2,
  logger = console,
} = {}) {
  const runPrune = () => {
    if (!releasesDir || !fs.existsSync(releasesDir)) return;
    const dynamicKeep = typeof getKeepDirs === 'function' ? getKeepDirs() : [];
    const keepSet = new Set(
      [...(Array.isArray(keepDirs) ? keepDirs : []), ...(Array.isArray(dynamicKeep) ? dynamicKeep : [])]
        .filter(Boolean)
        .map((d) => path.resolve(d)),
    );
    try {
      const entries = fs.readdirSync(releasesDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => {
          const full = path.resolve(path.join(releasesDir, d.name));
          const mtimeMs = fs.statSync(full).mtimeMs;
          return { full, mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (let i = 0; i < entries.length; i += 1) {
        if (i < maxKeep || keepSet.has(entries[i].full)) continue;
        try { fs.rmSync(entries[i].full, { recursive: true, force: true }); } catch {}
      }
    } catch (err) {
      logger?.warn?.('[release-prune] best-effort cleanup failed:', err?.message || err);
    }
  };
  const safeDelay = Math.max(0, Number(delayMs) || 0);
  if (safeDelay === 0) {
    runPrune();
    return { cancel: () => {} };
  }
  const timer = setTimeout(runPrune, safeDelay);
  timer.unref?.();
  return { cancel: () => clearTimeout(timer) };
}
