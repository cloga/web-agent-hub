'use strict';

function isDeployed(env = process.env) {
  return /^(production|staging)$/i.test(String(env.NODE_ENV || '').trim())
    || /^(production|staging)$/i.test(String(env.AZURE_FUNCTIONS_ENVIRONMENT || '').trim())
    || Object.keys(env).some((key) => /^(WEBSITE_|WEBSITES_|REGION_NAME$)/.test(key) && Boolean(env[key]));
}

function allowDevDefaults(env = process.env) {
  if (env.HUB_ALLOW_DEV_DEFAULTS !== '1') return false;
  if (isDeployed(env)) {
    throw new Error('HUB_ALLOW_DEV_DEFAULTS must not be enabled in Azure or production.');
  }
  return true;
}

module.exports = { isDeployed, allowDevDefaults };
