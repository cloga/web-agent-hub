'use strict';

const crypto = require('node:crypto');
const { isDeployed } = require('./deploymentEnvironment');

/**
 * Minimal RFC 8949 CBOR decoder supporting the subset used by WebAuthn
 * attestationObject and COSE public keys (unsigned/negative ints, byte/text
 * strings, arrays, maps, simple booleans/null).
 */
function decodeCborAt(buf, offset) {
  if (offset >= buf.length) {
    throw new Error('Unexpected end of CBOR input.');
  }
  const initial = buf[offset];
  const major = initial >> 5;
  const info = initial & 0x1f;
  let pos = offset + 1;

  function readLength() {
    if (info < 24) return info;
    if (info === 24) {
      if (pos + 1 > buf.length) throw new Error('Truncated CBOR uint8.');
      const v = buf[pos];
      pos += 1;
      return v;
    }
    if (info === 25) {
      if (pos + 2 > buf.length) throw new Error('Truncated CBOR uint16.');
      const v = buf.readUInt16BE(pos);
      pos += 2;
      return v;
    }
    if (info === 26) {
      if (pos + 4 > buf.length) throw new Error('Truncated CBOR uint32.');
      const v = buf.readUInt32BE(pos);
      pos += 4;
      return v;
    }
    if (info === 27) {
      if (pos + 8 > buf.length) throw new Error('Truncated CBOR uint64.');
      const v = Number(buf.readBigUInt64BE(pos));
      pos += 8;
      return v;
    }
    throw new Error(`Unsupported CBOR additional info: ${info}`);
  }

  if (major === 0) {
    return { value: readLength(), offset: pos };
  }
  if (major === 1) {
    return { value: -1 - readLength(), offset: pos };
  }
  if (major === 2) {
    const len = readLength();
    if (pos + len > buf.length) throw new Error('Truncated CBOR byte string.');
    return { value: buf.subarray(pos, pos + len), offset: pos + len };
  }
  if (major === 3) {
    const len = readLength();
    if (pos + len > buf.length) throw new Error('Truncated CBOR text string.');
    return { value: buf.subarray(pos, pos + len).toString('utf8'), offset: pos + len };
  }
  if (major === 4) {
    const len = readLength();
    const arr = [];
    for (let i = 0; i < len; i += 1) {
      const item = decodeCborAt(buf, pos);
      arr.push(item.value);
      pos = item.offset;
    }
    return { value: arr, offset: pos };
  }
  if (major === 5) {
    const len = readLength();
    const map = new Map();
    for (let i = 0; i < len; i += 1) {
      const key = decodeCborAt(buf, pos);
      const val = decodeCborAt(buf, key.offset);
      map.set(key.value, val.value);
      pos = val.offset;
    }
    return { value: map, offset: pos };
  }
  if (major === 6) {
    // Tag: skip tag number and decode tagged value
    readLength();
    return decodeCborAt(buf, pos);
  }
  if (major === 7) {
    if (info === 20) return { value: false, offset: pos };
    if (info === 21) return { value: true, offset: pos };
    if (info === 22) return { value: null, offset: pos };
    if (info === 23) return { value: undefined, offset: pos };
    throw new Error(`Unsupported CBOR simple value: ${info}`);
  }
  throw new Error(`Unsupported CBOR major type: ${major}`);
}

function decodeCbor(buf) {
  return decodeCborAt(Buffer.isBuffer(buf) ? buf : Buffer.from(buf), 0).value;
}

function fromBase64Url(str) {
  if (typeof str !== 'string' || !str) {
    throw new Error('Expected non-empty base64url string.');
  }
  return Buffer.from(str, 'base64url');
}

function toBase64Url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseAuthenticatorData(authDataBuf) {
  const buf = Buffer.isBuffer(authDataBuf) ? authDataBuf : Buffer.from(authDataBuf);
  if (buf.length < 37) {
    throw new Error('Authenticator data is too short.');
  }
  const rpIdHash = buf.subarray(0, 32);
  const flags = buf[32];
  const up = Boolean(flags & 0x01);
  const uv = Boolean(flags & 0x04);
  const at = Boolean(flags & 0x40);
  const signCount = buf.readUInt32BE(33);

  const result = {
    rpIdHash,
    flags,
    up,
    uv,
    at,
    signCount,
    aaguid: null,
    credentialId: null,
    credentialPublicKeyCose: null,
  };

  if (at) {
    if (buf.length < 55) {
      throw new Error('Attested credential data is truncated.');
    }
    const aaguid = buf.subarray(37, 53);
    const credIdLen = buf.readUInt16BE(53);
    const credIdStart = 55;
    const credIdEnd = credIdStart + credIdLen;
    if (credIdEnd > buf.length) {
      throw new Error('Credential ID length exceeds authenticator data.');
    }
    const credentialId = toBase64Url(buf.subarray(credIdStart, credIdEnd));
    const coseDecoded = decodeCborAt(buf, credIdEnd);
    if (!(coseDecoded.value instanceof Map)) {
      throw new Error('COSE public key must be a CBOR map.');
    }
    result.aaguid = aaguid.toString('hex');
    result.credentialId = credentialId;
    result.credentialPublicKeyCose = coseDecoded.value;
  }

  return result;
}

function coseKeyToJwk(coseMap) {
  const kty = coseMap.get(1);
  const alg = coseMap.get(3);

  // EC2 (ES256 / P-256)
  if (kty === 2 && alg === -7) {
    const crv = coseMap.get(-1);
    const x = coseMap.get(-2);
    const y = coseMap.get(-3);
    if (crv !== 1 || !Buffer.isBuffer(x) || !Buffer.isBuffer(y)) {
      throw new Error('Unsupported EC2 COSE key parameters (only P-256 / ES256 is supported).');
    }
    const jwk = {
      kty: 'EC',
      crv: 'P-256',
      x: toBase64Url(x),
      y: toBase64Url(y),
    };
    // Validate key can be loaded by Node crypto
    crypto.createPublicKey({ key: jwk, format: 'jwk' });
    return { jwk, alg: -7 };
  }

  // RSA (RS256)
  if (kty === 3 && alg === -257) {
    const n = coseMap.get(-1);
    const e = coseMap.get(-2);
    if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e)) {
      throw new Error('Invalid RSA COSE key parameters.');
    }
    const jwk = {
      kty: 'RSA',
      n: toBase64Url(n),
      e: toBase64Url(e),
    };
    crypto.createPublicKey({ key: jwk, format: 'jwk' });
    return { jwk, alg: -257 };
  }

  throw new Error(`Unsupported COSE key type/algorithm: kty=${kty}, alg=${alg}`);
}

function verifyClientData(clientDataJSONB64, { expectedType, expectedChallenge, expectedOrigin }) {
  const raw = fromBase64Url(clientDataJSONB64);
  let clientData;
  try {
    clientData = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new Error('Invalid clientDataJSON.');
  }
  if (clientData.type !== expectedType) {
    throw new Error(`Unexpected WebAuthn ceremony type: ${clientData.type}`);
  }
  if (!timingSafeEqualStr(String(clientData.challenge || ''), String(expectedChallenge || ''))) {
    throw new Error('WebAuthn challenge mismatch.');
  }
  if (String(clientData.origin || '') !== String(expectedOrigin || '')) {
    throw new Error(`WebAuthn origin mismatch: expected ${expectedOrigin}, got ${clientData.origin}`);
  }
  return { raw, clientData };
}

function verifyRpIdHash(rpIdHash, expectedRpId) {
  const expectedHash = crypto.createHash('sha256').update(String(expectedRpId), 'utf8').digest();
  if (rpIdHash.length !== expectedHash.length || !crypto.timingSafeEqual(rpIdHash, expectedHash)) {
    throw new Error('WebAuthn RP ID hash mismatch.');
  }
}

function verifyRegistrationResponse({ response, expectedChallenge, expectedOrigin, expectedRpId }) {
  if (!response || !response.clientDataJSON || !response.attestationObject) {
    throw new Error('Missing WebAuthn registration response fields.');
  }
  verifyClientData(response.clientDataJSON, {
    expectedType: 'webauthn.create',
    expectedChallenge,
    expectedOrigin,
  });

  const attObj = decodeCbor(fromBase64Url(response.attestationObject));
  if (!(attObj instanceof Map)) {
    throw new Error('Invalid attestationObject CBOR.');
  }
  const authDataBuf = attObj.get('authData');
  if (!Buffer.isBuffer(authDataBuf)) {
    throw new Error('Missing authData in attestationObject.');
  }

  const parsed = parseAuthenticatorData(authDataBuf);
  verifyRpIdHash(parsed.rpIdHash, expectedRpId);
  if (!parsed.up) {
    throw new Error('User presence flag not set in registration.');
  }
  if (!parsed.at || !parsed.credentialId || !parsed.credentialPublicKeyCose) {
    throw new Error('Attested credential data missing in registration.');
  }

  const { jwk, alg } = coseKeyToJwk(parsed.credentialPublicKeyCose);
  return {
    credentialId: parsed.credentialId,
    publicKeyJwk: jwk,
    alg,
    signCount: parsed.signCount,
    aaguid: parsed.aaguid,
  };
}

function verifyAuthenticationResponse({
  response,
  expectedChallenge,
  expectedOrigin,
  expectedRpId,
  credential,
}) {
  if (!response || !response.clientDataJSON || !response.authenticatorData || !response.signature) {
    throw new Error('Missing WebAuthn authentication response fields.');
  }
  if (!credential || !credential.publicKeyJwk) {
    throw new Error('Stored Passkey credential is missing public key.');
  }

  const { raw: clientDataRaw } = verifyClientData(response.clientDataJSON, {
    expectedType: 'webauthn.get',
    expectedChallenge,
    expectedOrigin,
  });

  const authDataBuf = fromBase64Url(response.authenticatorData);
  const parsed = parseAuthenticatorData(authDataBuf);
  verifyRpIdHash(parsed.rpIdHash, expectedRpId);
  if (!parsed.up) {
    throw new Error('User presence flag not set in authentication.');
  }

  const clientDataHash = crypto.createHash('sha256').update(clientDataRaw).digest();
  const signedData = Buffer.concat([authDataBuf, clientDataHash]);
  const signature = fromBase64Url(response.signature);

  const publicKey = crypto.createPublicKey({ key: credential.publicKeyJwk, format: 'jwk' });
  const verified = crypto.verify('sha256', signedData, publicKey, signature);
  if (!verified) {
    throw new Error('Passkey signature verification failed.');
  }

  const prevCount = Number(credential.signCount || 0);
  if (prevCount > 0 && parsed.signCount > 0 && parsed.signCount <= prevCount) {
    throw new Error('Passkey signCount rollback detected.');
  }

  return { newSignCount: parsed.signCount };
}

function getRequestHeader(request, name) {
  if (!request || !request.headers) return '';
  if (typeof request.headers.get === 'function') {
    return request.headers.get(name) || '';
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(request.headers)) {
    if (k.toLowerCase() === lower) return String(v || '');
  }
  return '';
}

function deriveWebAuthnContext(request, env = process.env) {
  const configuredOrigin = String(env.HUB_WEBAUTHN_ORIGIN || env.HUB_PUBLIC_URL || '').trim();
  const deployed = isDeployed(env);
  if (deployed && !configuredOrigin) {
    throw new Error('Production requires HUB_WEBAUTHN_ORIGIN or HUB_PUBLIC_URL.');
  }
  let detectedOrigin = '';

  // Azure Static Web Apps Managed Functions receive the public URL in x-ms-original-url,
  // while `host` is the internal *.azurewebsites.net backend host.
  const originalUrl = configuredOrigin ? '' : getRequestHeader(request, 'x-ms-original-url').trim();
  if (originalUrl) {
    try {
      const u = new URL(originalUrl);
      detectedOrigin = u.origin;
    } catch {
      // ignore malformed header
    }
  }

  if (!configuredOrigin && !detectedOrigin) {
    const rawHost = (
      getRequestHeader(request, 'x-forwarded-host')
      || getRequestHeader(request, 'host')
      || 'localhost'
    ).split(',')[0].trim();
    const hostname = rawHost.replace(/:\d+$/, '').toLowerCase();
    const isLocal = hostname === 'localhost' || hostname === '127.0.0.1';
    const proto = (
      getRequestHeader(request, 'x-forwarded-proto')
      || (isLocal ? 'http' : 'https')
    ).split(',')[0].trim().toLowerCase();
    detectedOrigin = `${proto}://${rawHost}`;
  }

  const url = new URL(configuredOrigin || detectedOrigin);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && local && !deployed))
      || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('WebAuthn requires an HTTPS origin (HTTP is allowed only on local loopback).');
  }
  const rpId = String(env.HUB_WEBAUTHN_RP_ID || url.hostname).trim().toLowerCase();
  if (url.hostname !== rpId && (!rpId.includes('.') || !url.hostname.endsWith(`.${rpId}`))) {
    throw new Error('HUB_WEBAUTHN_RP_ID must match the configured origin or a parent domain.');
  }
  const rpName = String(env.HUB_WEBAUTHN_RP_NAME || 'Web Agent Hub').trim();
  return { rpId, origin: url.origin, rpName };
}

module.exports = {
  decodeCbor,
  parseAuthenticatorData,
  coseKeyToJwk,
  verifyRegistrationResponse,
  verifyAuthenticationResponse,
  deriveWebAuthnContext,
  toBase64Url,
  fromBase64Url,
};
