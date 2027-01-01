import assert from 'node:assert/strict';
import test from 'node:test';
import {
  checkAppScope, inspectElementRisk, parseAllowedApps, validateAndroidTarget,
} from '../src/androidPhoneGuard.mjs';

test('wireless targets require canonical private IPv4 and a bounded port, not a serial fallback', () => {
  for (const target of ['USB_FIXTURE-1', '10.0.0.1:1', '172.16.0.1:65535', '172.31.0.1:42', '192.168.0.1:42']) {
    assert.equal(validateAndroidTarget(target).ok, true, target);
  }
  for (const target of [
    '', null, 123, 'x', 'x'.repeat(65), '-s', '--help', 'usb;id', 'usb|id', 'usb`id`', 'usb\n', 'usb $(id)',
    '192.0.2.1:42', '198.51.100.1', '0.0.0.0:1', '127.0.0.1:123', '172.15.0.1:1', '172.32.0.1:1',
    '10.0.0.1', '10.0.0.256:1', '10.00.0.1:1', '10.0.0.1:0', '10.0.0.1:65536', '10.0.0.1:-1',
    '10.0.0.1:42:3', 'localhost:5555', '[::1]:5555', '::1', 'example.org:42',
  ]) assert.equal(validateAndroidTarget(target).code, 'PHONE_INVALID_TARGET', String(target));
});

test('scope accepts only exact valid packages and fails closed on malformed configuration', () => {
  const { allowedApps } = parseAllowedApps(' org.example.notes,org.example.a_2,org.example.notes ');
  assert.equal(allowedApps.size, 2);
  assert.equal(checkAppScope('org.example.notes', allowedApps).ok, true);
  assert.equal(checkAppScope('org.example.notes.extra', allowedApps).code, 'PHONE_APP_NOT_ALLOWED');
  assert.equal(checkAppScope('org.example.notes', new Set()).code, 'PHONE_APP_ALLOWLIST_REQUIRED');
  for (const pkg of ['app', '2org.name', 'org..name', 'org.example.*', '-p', 'org.a;id', 'org.a\nid', 'org.a-b']) {
    assert.equal(parseAllowedApps(['org.example.notes', pkg]).code, 'PHONE_INVALID_PACKAGE');
    assert.equal(checkAppScope(pkg, new Set([pkg])).code, 'PHONE_INVALID_PACKAGE');
  }
});

test('sensitive packages cannot be opted in', () => {
  const packages = ['com.eg.android.AlipayGphone', 'com.android.settings', 'com.android.settings.security',
    ...['BANK', 'wallet', 'pay', 'finance', 'cmb', 'icbc', 'ccb', 'abchina', 'boc', 'authenticator', 'keepass',
      '1password', 'bitwarden', 'packageinstaller', 'permissioncontroller', 'mms', 'messaging'].map(s => `org.${s}.app`)];
  const { allowedApps } = parseAllowedApps(new Set(packages));
  for (const packageName of packages) {
    assert.deepEqual(checkAppScope(packageName, allowedApps), {
      ok: false, code: 'PHONE_SENSITIVE_APP_BLOCKED', packageName,
    });
  }
});

for (const [category, labels] of Object.entries({
  password: ['密码', '口令', '验证码', '动态码', '支付密码', 'password', 'passcode', 'PIN', 'otp', 'verification_code'],
  payment: ['付款', '确认支付', '结算', '提交订单', '下单', '转账', '发红包', '打款', '充值', '开通会员', '订阅',
    'pay', 'buy now', 'placeOrder', 'checkout', 'transfer', 'subscribe', 'purchase', 'btn_pay_now'],
  send_message: ['发送', '发出', '发表', '发布', '群发', 'send', 'post', 'publish', 'btnSendMessage', 'ＳＥＮＤ'],
  destructive_or_install: ['删除', '注销', '清空', '卸载', '安装', '允许安装', '恢复出厂', '确认授权', 'delete',
    'remove', 'uninstall', 'install', 'clear all', 'deactivate'],
})) {
  test(`${category} is blocked on the control and parent, without reflecting field contents`, () => {
    for (const label of labels) {
      for (const element of [{ text: `${label} private-marker` }, { parent: { contentDesc: label } },
        { resourceId: `org.example:id/${label}` }]) {
        const result = inspectElementRisk(element);
        assert.equal(result.code, category === 'password' ? 'PHONE_PASSWORD_FIELD_BLOCKED' : 'PHONE_HIGH_RISK_BLOCKED', label);
        assert.equal(result.riskCategory, category);
        assert.equal(result.requiresHumanApproval, true);
        assert.ok(result.matchedLabel);
        assert.doesNotMatch(JSON.stringify(result), /private-marker/);
      }
    }
  });
}

test('a password flag takes precedence over labels; ordinary controls remain usable', () => {
  assert.equal(inspectElementRisk({ text: 'Buy now', parent: { password: true } }).code, 'PHONE_PASSWORD_FIELD_BLOCKED');
  assert.equal(inspectElementRisk({ text: 'Search', resourceId: 'org.example:id/query' }).ok, true);
});
