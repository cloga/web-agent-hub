import { chromium } from 'playwright';

export function launchBrowser() {
  return chromium.launch({
    headless: true,
    ...(process.env.BROWSER_PATH ? { executablePath: process.env.BROWSER_PATH } : {}),
  });
}
