import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { checkServerFrameSends, receiverTypes, verifyServerFrameDelivery } from '../lib/server-frame-delivery.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const types = new Set(['turn.cancel', 'turn.start', 'turn.queue_pressure', 'work_order.merge_pr', 'host.protocol_probe']);
const constants = new Map([['TURN_QUEUE_PRESSURE', 'turn.queue_pressure'], ['WORK_ORDER_MERGE_PR', 'work_order.merge_pr']]);
const issues = (source) => checkServerFrameSends(source, 'api/src/example.js', types, constants).findings;

test('receiver trust is derived from all production adapter source trees; unknown gates fail closed', (t) => {
  const root = fs.mkdtempSync(path.join(here, '.frame-fixture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function write(file, text) {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
  write('adapters/shared/bridge.mjs', "function recv(env, {fromHub}) { if(env.type === 'work_order.merge_pr') { if (!fromHub) return; } }");
  write('adapters/copilot-worker/test/example.mjs', "if (!fromHub) throw Error('not production')");
  write('adapters/dsh-plugin/lib/generated.js', 'if (!fromHub) throw Error()');
  write('api/src/lib/protocol.js', "const EVENT_TYPES = Object.freeze({MERGE:'work_order.merge_pr'});");
  write('api/src/first.js', "sendToUser({userId:hostGroup(hostId),message:buildEnvelope(EVENT_TYPES.MERGE,{})});");
  write('api/src/functions/deep/second.js', "const cmd = {type:'future.special'}; sendToGroup({group:hostGroup(id),message:cmd});");
  assert.deepEqual(verifyServerFrameDelivery(root).types, ['work_order.merge_pr']);
  write('adapters/copilot-worker/src/nested/receiver.js', "function recv(msg, frame) { if (msg.type === 'future.special' && frame.from !== 'server') return; }");
  assert.throws(() => verifyServerFrameDelivery(root), /second\.js:1: future\.special requires sendToUser/);
  write('api/src/functions/deep/second.js', "const cmd = {type:'future.special'}; sendToUser({userId:hostGroup(id),message:cmd});");
  assert.deepEqual(verifyServerFrameDelivery(root).types, ['future.special', 'work_order.merge_pr']);
  write('adapters/dsh-plugin/src/unknown.js', 'function receive(env, fromHub) { if (!fromHub) return; }');
  assert.throws(() => verifyServerFrameDelivery(root), /unknown\.js:1: classify new server-origin receiver gate/);
});

test('scans direct and aliased host sends, payload modes and conditional user/group dispatch', () => {
  for (const [type, message] of [
    ['turn.queue_pressure', 'buildEnvelope(EVENT_TYPES.TURN_QUEUE_PRESSURE, snapshot)'],
    ['work_order.merge_pr', 'buildEnvelope(EVENT_TYPES.WORK_ORDER_MERGE_PR, claim.result.payload)'],
    ['turn.cancel', "buildEnvelope('turn.cancel', {reason:'work_order_stop'})"],
    ['turn.start', "buildEnvelope('turn.start', {queuePressure})"],
    ['host.protocol_probe', "{type:'host.protocol_probe',payload:{runId,nonce}}"],
  ]) {
    const source = `const cmd = ${message}; const deliver = sendToGroup;\n deliver({group: hostGroup(id), message:cmd});`;
    assert.ok(issues(source).some((msg) => msg.includes(`example.js:2: ${type} requires sendToUser`)));
    assert.deepEqual(issues(source.replace('sendToGroup', 'sendToUser').replace('group:', 'userId:')), []);
    assert.equal(issues(source.replace('sendToGroup', 'sendToUser').replace('group: hostGroup', 'userId: sessionGroup')).length, 1);
  }
  const router = 'function dispatchTurnStartReliably(s,h,envelope){return envelope.payload?.queuePressure ? sendToUser({userId:hostGroup(h),message:envelope}) : sendToGroup({group:hostGroup(h),message:envelope});}';
  assert.deepEqual(issues(router), []);
  assert.equal(issues(router.replace('sendToUser', 'sendToGroup')).length, 1);
  assert.equal(issues(router.replace('envelope.payload?', 'unrelated.payload?')).length, 1);
  assert.match(issues('configure({sendToUser:sendToGroup});')[0], /wired to sendToGroup/);
  assert.match(issues("function probe({sendToUser = transport.sendToGroup} = {}) {sendToUser({userId:hostGroup(id),message:buildEnvelope('host.protocol_probe',data)});}")[0], /requires sendToUser/);
  assert.match(issues("function probe(){return buildEnvelope('host.protocol_probe',data)}; publishViaOpaqueWrapper(probe())")[0], /no verifiable transport/);
  assert.deepEqual(issues("const {WORK_ORDER_MERGE_PR: kind}=EVENT_TYPES; const {sendToUser: deliver}=pubsub; deliver({userId:hostGroup(id),message:buildEnvelope(kind,data)});"), []);
  assert.equal(issues("const {WORK_ORDER_MERGE_PR: kind}=EVENT_TYPES; const {sendToGroup: deliver}=pubsub; deliver({group:hostGroup(id),message:buildEnvelope(kind,data)});").length, 1);
  assert.deepEqual(issues("const cmd=buildEnvelope('turn.cancel',{reason:'user'}); sendToGroup({group:g,message:cmd});"), []);
  assert.deepEqual(issues("// sendToGroup({group:g,message:{type:'work_order.merge_pr'}});\nsendToGroup({group:g,message:buildEnvelope('turn.start',{prompt})});"), []);
});

test('real API has a verified host-user send for each current shared receiver mode', () => {
  const { files, types: observed } = verifyServerFrameDelivery(path.resolve(here, '../..'));
  assert.ok(files > 0);
  for (const type of types) assert.ok(observed.includes(type), `missing receiver gate / send: ${type}`);
  assert.throws(() => receiverTypes('if (dynamic(event) && !fromHub) throw Error()', 'receiver.js'), /classify new/);
});
