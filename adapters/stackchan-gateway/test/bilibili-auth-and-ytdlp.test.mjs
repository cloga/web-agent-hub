import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createBilibiliAuthClient,
  parseBilibiliCookiesInput,
} from '../src/bilibiliAuth.mjs';
import { buildYtdlpArgs, buildYtdlpVideoArgs, createYtdlpMediaClient } from '../src/ytdlpMedia.mjs';
import {
  buildConnectorDiagnosticsSnapshot,
  executeConnectorCommand,
  projectConnectorCommandResult,
} from '../src/hubConnectorCommands.mjs';

test('parseBilibiliCookiesInput parses Netscape & Cookie headers, filters non-bilibili domains, and requires SESSDATA', () => {
  const netscape = [
    '# Netscape HTTP Cookie File',
    '.evil.example\tTRUE\t/\tTRUE\t1900000000\tSESSDATA\tevil',
    '#HttpOnly_.bilibili.com\tTRUE\t/\tTRUE\t1900000000\tSESSDATA\tabc123',
    '.bilibili.com\tTRUE\t/\tTRUE\t1900000000\tbili_jct\tjct456',
  ].join('\n');
  const parsed = parseBilibiliCookiesInput(netscape);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.cookies.length, 2);
  assert.ok(parsed.cookies.every((c) => c.domain === '.bilibili.com'));

  const header = parseBilibiliCookiesInput('Cookie: SESSDATA=hdr_val; DedeUserID=999');
  assert.equal(header.ok, true);
  assert.equal(header.cookies.find((c) => c.name === 'SESSDATA')?.value, 'hdr_val');

  const missing = parseBilibiliCookiesInput('bili_jct=only_jct');
  assert.equal(missing.ok, false);
  assert.match(missing.error, /SESSDATA/);
});

test('createBilibiliAuthClient supports QR login lifecycle, local 0600 cookie storage, manual import, and logout', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-auth-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cookiesFile = path.join(dir, 'bilibili-cookies.txt');
  const authFile = path.join(dir, 'bilibili-auth.json');

  let pollStage = 0;
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('/qrcode/generate')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({
          code: 0,
          data: {
            qrcode_key: 'qr_key_abc',
            url: 'https://passport.bilibili.com/h5-app/passport/login/scan?qrcode_key=qr_key_abc',
          },
        }),
      };
    }
    if (u.includes('/qrcode/poll')) {
      pollStage += 1;
      if (pollStage === 1) {
        return { ok: true, status: 200, headers: new Headers(), json: async () => ({ code: 0, data: { code: 86101, message: '未扫码' } }) };
      }
      if (pollStage === 2) {
        return { ok: true, status: 200, headers: new Headers(), json: async () => ({ code: 0, data: { code: 86090, message: '已扫码' } }) };
      }
      const headers = new Headers();
      headers.append('set-cookie', 'SESSDATA=qr_sess_token; Domain=.bilibili.com; Path=/; HttpOnly');
      headers.append('set-cookie', 'bili_jct=qr_jct_token; Domain=.bilibili.com; Path=/');
      return {
        ok: true,
        status: 200,
        headers,
        json: async () => ({
          code: 0,
          data: {
            code: 0,
            url: 'https://passport.biligame.com/crossDomain?DedeUserID=42&Expires=1900000000',
          },
        }),
      };
    }
    if (u.includes('/x/web-interface/nav')) {
      const cookieHdr = String(opts.headers?.Cookie || '');
      if (cookieHdr.includes('bad_sess')) {
        return { ok: true, status: 200, headers: new Headers(), json: async () => ({ code: -101, message: '账号未登录', data: { isLogin: false } }) };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({ code: 0, data: { isLogin: true, uname: '小智B站号', mid: 42, vipStatus: 1 } }),
      };
    }
    throw new Error(`Unexpected URL: ${u}`);
  };

  const client = createBilibiliAuthClient({ cookiesFile, authFile, fetchImpl });
  assert.equal(client.getAuthStatus().loggedIn, false);
  assert.equal(client.getCookieFilePath(), '');

  const qr = await client.startQrLogin();
  assert.equal(qr.ok, true);
  assert.equal(qr.key, 'qr_key_abc');
  assert.match(qr.qrurl, /^https:\/\/passport\.bilibili\.com\//);

  assert.equal((await client.checkQrLogin('qr_key_abc')).status, 'waiting');
  assert.equal((await client.checkQrLogin('qr_key_abc')).status, 'scanned');
  const confirmed = await client.checkQrLogin('qr_key_abc');
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.status, 'confirmed');
  assert.equal(confirmed.auth.loggedIn, true);
  assert.equal(confirmed.auth.nickname, '小智B站号');
  assert.equal(confirmed.auth.isVip, true);
  assert.equal(confirmed.auth.cookie, undefined);
  assert.equal(client.getCookieFilePath(), cookiesFile);

  const fileContent = fs.readFileSync(cookiesFile, 'utf8');
  assert.match(fileContent, /# Netscape HTTP Cookie File/);
  assert.match(fileContent, /\.bilibili\.com\tTRUE\t\/\tTRUE\t\d+\tSESSDATA\tqr_sess_token/);

  // Reject invalid manual cookie without clobbering existing valid cookie
  const badImport = await client.importCookies('SESSDATA=bad_sess');
  assert.equal(badImport.ok, false);
  assert.equal(client.getAuthStatus().loggedIn, true);

  // Logout removes local files
  const out = client.logout();
  assert.equal(out.ok, true);
  assert.equal(out.auth.loggedIn, false);
  assert.equal(fs.existsSync(cookiesFile), false);
  assert.equal(client.getCookieFilePath(), '');
});

test('ytdlpMedia uses direct connection + --cookies ONLY for Bilibili and never leaks cookies to YouTube', async () => {
  const biliArgs = buildYtdlpArgs('bilisearch1:稻香', 'http://127.0.0.1:7890', {
    bilibiliCookiesFile: '/tmp/bilibili-cookies.txt',
  });
  assert.ok(biliArgs.includes('--cookies'));
  assert.ok(biliArgs.includes('/tmp/bilibili-cookies.txt'));
  assert.equal(biliArgs.includes('--proxy'), false, 'Bilibili must always stay direct without proxy');

  const ytArgs = buildYtdlpArgs('ytsearch1:稻香', 'http://127.0.0.1:7890', {
    bilibiliCookiesFile: '/tmp/bilibili-cookies.txt',
  });
  assert.equal(ytArgs.includes('--cookies'), false, 'Bilibili cookies must never be sent to YouTube');
  assert.ok(ytArgs.includes('--proxy'));

  const biliVideoArgs = buildYtdlpVideoArgs('https://www.bilibili.com/video/BV1xx411c7mD', 'http://127.0.0.1:7890', {
    bilibiliCookiesFile: '/tmp/bilibili-cookies.txt',
  });
  assert.ok(biliVideoArgs.includes('--cookies'));
  assert.equal(biliVideoArgs.includes('--proxy'), false);

  let capturedArgs = null;
  const media = createYtdlpMediaClient({
    getBilibiliCookiesFile: () => '/tmp/live-bili.txt',
    execFileImpl: (_bin, args, _opts, cb) => {
      capturedArgs = args;
      cb(null, '稻香\t周杰伦\thttps://cdn.example.com/audio.m4a\n', '');
    },
    lookupImpl: async () => ({ address: '93.184.216.34', family: 4 }),
  });
  assert.equal(media.getStatus().bilibiliLoggedIn, true);
  const res = await media.searchAndResolve('稻香', { source: 'bilibili' });
  assert.equal(res.ok, true);
  assert.ok(capturedArgs.includes('--cookies'));
  assert.ok(capturedArgs.includes('/tmp/live-bili.txt'));
});

test('hubConnectorCommands routes and sanitizes bilibili_* commands and diagnostics', async () => {
  const gateway = {
    bilibiliStatus: () => ({ ok: true, auth: { enabled: true, loggedIn: true, nickname: '小智', isVip: true, source: 'qr', cookieFilePresent: true, cookie: 'LEAK' } }),
    bilibiliQrStart: async () => ({ ok: true, key: 'k1', qrurl: 'https://passport.bilibili.com/scan?k=1' }),
    bilibiliQrCheck: async () => ({ ok: true, code: 0, status: 'confirmed', message: 'ok', auth: { enabled: true, loggedIn: true, nickname: '小智', isVip: false, cookieFilePresent: true } }),
    bilibiliCookieSet: async () => ({ ok: true, auth: { enabled: true, loggedIn: true, nickname: '小智', isVip: false, source: 'cookie', cookieFilePresent: true } }),
    bilibiliLogout: () => ({ ok: true, auth: { enabled: true, loggedIn: false, nickname: '', isVip: false, cookieFilePresent: false } }),
  };

  const st = await executeConnectorCommand('bilibili_status', {}, gateway);
  const projected = projectConnectorCommandResult('bilibili_status', st);
  assert.equal(projected.auth.nickname, '小智');
  assert.equal(projected.auth.cookie, undefined);

  const qr = projectConnectorCommandResult('bilibili_qr_start', await executeConnectorCommand('bilibili_qr_start', {}, gateway));
  assert.equal(qr.key, 'k1');
  assert.match(qr.qrurl, /^https:\/\/passport\.bilibili\.com\//);

  const snap = buildConnectorDiagnosticsSnapshot({
    bilibili: { enabled: true, loggedIn: true, nickname: '小智', isVip: true, cookieFilePresent: true },
    ytdlp: { enabled: true, available: true, bilibiliLoggedIn: true, bin: 'yt-dlp' },
  });
  assert.equal(snap.bilibili.loggedIn, true);
  assert.equal(snap.ytdlp.bilibiliLoggedIn, true);
});
