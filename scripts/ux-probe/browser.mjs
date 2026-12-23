import { createRequire } from 'node:module';

let cachedChromium;
async function resolveChromium() {
  if (cachedChromium) return cachedChromium;
  try {
    ({ chromium: cachedChromium } = await import('playwright'));
  } catch (err) {
    if (err?.code !== 'ERR_MODULE_NOT_FOUND') throw err;
    const require = createRequire(import.meta.url);
    ({ chromium: cachedChromium } = require('playwright'));
  }
  return cachedChromium;
}

export async function launchBrowser() {
  const chromium = await resolveChromium();
  return chromium.launch({
    headless: true,
    ...(process.env.BROWSER_PATH ? { executablePath: process.env.BROWSER_PATH } : {}),
  });
}
