'use strict';

const crypto = require('node:crypto');
const { sha256Hex } = require('./auth');

const ONE_LINE_INSTALL_ADAPTERS = new Set(['copilot-cli', 'dsh']);
const PAIRING_CODE_RE = /^pair_[A-Za-z0-9_-]{16,128}$/;

function buildOneLineInstallCommands({ origin, pairingCode, adapterType = 'copilot-cli' } = {}) {
  const cleanOrigin = String(origin || '').trim().replace(/\/+$/, '');
  const cleanCode = String(pairingCode || '').trim();
  if (!cleanOrigin || !PAIRING_CODE_RE.test(cleanCode) || !ONE_LINE_INSTALL_ADAPTERS.has(adapterType)) {
    return null;
  }

  const linuxAdapterFlag = adapterType === 'dsh' ? '--adapter dsh ' : '';
  const windowsAdapterFlag = adapterType === 'dsh' ? '-Adapter dsh ' : '';

  return {
    linux: `curl -fsSL "${cleanOrigin}/install.sh" | bash -s -- --hub "${cleanOrigin}" ${linuxAdapterFlag}--code "${cleanCode}"`,
    windows: `irm "${cleanOrigin}/install.ps1" | iex; Install-WebAgentHub -Hub "${cleanOrigin}" ${windowsAdapterFlag}-Code "${cleanCode}"`,
    statusLinux: `curl -fsSL "${cleanOrigin}/install.sh" | bash -s -- --hub "${cleanOrigin}" --status`,
    statusWindows: `irm "${cleanOrigin}/install.ps1" | iex; Install-WebAgentHub -Hub "${cleanOrigin}" -Status`,
    uninstallLinux: `curl -fsSL "${cleanOrigin}/install.sh" | bash -s -- --hub "${cleanOrigin}" --uninstall`,
    uninstallWindows: `irm "${cleanOrigin}/install.ps1" | iex; Install-WebAgentHub -Hub "${cleanOrigin}" -Uninstall`,
  };
}

async function createNodePairingBundle(
  store,
  { origin, agentId, displayName, adapterType, allowedMembers, createdBy, ttlSec = 900 } = {},
) {
  if (!ONE_LINE_INSTALL_ADAPTERS.has(adapterType) || typeof store?.createHostPairingCode !== 'function') {
    return null;
  }

  const pairingCode = `pair_${crypto.randomBytes(24).toString('base64url')}`;
  const codeHash = sha256Hex(pairingCode);
  const record = await store.createHostPairingCode({
    codeHash,
    agentId,
    displayName,
    adapterType,
    allowedMembers,
    createdBy,
    ttlSec,
  });

  return {
    pairingCode,
    pairingExpiresAt: record.expiresAt,
    installCommands: buildOneLineInstallCommands({ origin, pairingCode, adapterType }),
  };
}

module.exports = {
  ONE_LINE_INSTALL_ADAPTERS,
  buildOneLineInstallCommands,
  createNodePairingBundle,
};
