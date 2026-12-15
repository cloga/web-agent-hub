'use strict';
const assert = require('node:assert/strict');

// Model the Azure management REST -> json.webpubsub.azure.v1 message boundary.
// https://learn.microsoft.com/en-us/azure/azure-web-pubsub/reference-json-webpubsub-subprotocol#message-response
class WireSocket {
  constructor(_url, protocol) {
    assert.equal(protocol, 'json.webpubsub.azure.v1');
    this.listeners = new Map();
  }
  addEventListener(type, listener) { this.listeners.set(type, listener); }
  async deliver(url, options, hostId) {
    assert.equal(options.method, 'POST');
    assert.equal(options.headers['Content-Type'], 'application/json');
    const path = new URL(url).pathname;
    const route = /^\/api\/hubs\/[^/]+\/(users|groups)\/([^/]+)\/:send$/.exec(path);
    assert.ok(route, path);
    const recipient = decodeURIComponent(route[2]);
    if (recipient !== `host:${hostId}`) return;
    const origin = route[1] === 'users' ? { from: 'server' } : { from: 'group', group: recipient };
    const frame = { type: 'message', ...origin, dataType: 'json', data: JSON.parse(options.body) };
    await this.listeners.get('message')({ data: JSON.stringify(frame) });
  }
}
const negotiateResponse = () => ({ ok: true, json: async () => ({ mode: 'webpubsub', url: 'wss://fixture.invalid/test' }) });
module.exports = { WireSocket, negotiateResponse };
