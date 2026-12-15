'use strict';
const { app } = require('@azure/functions');
const { startProbe, readProbe, acceptReceipt } = require('../lib/protocolLive');

const base = 'hosts/{hostId}/protocol-probes';
for (const [name, method, route, handle] of [
  ['startProtocolProbe', 'POST', base, startProbe],
  ['readProtocolProbe', 'GET', `${base}/{runId}`, readProbe],
  ['receiveProtocolReceipt', 'POST', `${base}/{runId}/receipt`, acceptReceipt],
]) app.http(name, { methods: [method], route, authLevel: 'anonymous', handler: req => handle(req) });
