import fs from 'node:fs';
import path from 'node:path';
import { parse } from './vendor/acorn/acorn.mjs';

const syntax = (text) => parse(text, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
const name = (node) => node?.name ?? node?.value;
const key = (node) => (!node?.computed || node.property?.type === 'Literal') && name(node?.property);
const prop = (node, field) => node?.properties?.findLast((p) => p.type === 'Property' && name(p.key) === field)?.value;
const unwrap = (node) => node?.type === 'ChainExpression' ? node.expression : node;

function walk(node, visit, parents = []) {
  if (!node?.type) return;
  visit(node, parents);
  parents.push(node);
  for (const child of Object.values(node)) {
    if (Array.isArray(child)) { for (const elem of child) walk(elem, visit, parents); }
    else if (child?.type) walk(child, visit, parents);
  }
  parents.pop();
}

function originPredicate(expr) {
  return expr.type === 'Identifier' && ['fromHub', 'serverFrame', 'fromServer'].includes(expr.name)
    || expr.type === 'BinaryExpression' && [expr.left, expr.right].some((x) => key(unwrap(x)) === 'from')
      && [expr.left, expr.right].some((x) => x.value === 'server');
}

function originBinding(node, parent) {
  // The frame decoder passes origin evidence to handleEnvelope; destructuring
  // binds those flags. Neither is itself an event-specific receiver gate.
  return parent?.type === 'Property' && ['fromHub', 'serverFrame', 'fromServer'].includes(name(parent.key))
    || parent?.type === 'AssignmentPattern' && parent.left === node
    || parent?.type === 'VariableDeclarator' && ['fromHub', 'serverFrame', 'fromServer'].includes(name(parent.id))
    || /Function/.test(parent?.type) && parent.params?.includes(node);
}

// Learn from production receivers, not a hand-maintained event allowlist.
// Fail if a new origin gate doesn't identify a literal event in its condition
// or enclosing type guard. Never treat frame.type === 'message' as an event.
export function receiverTypes(source, file) {
  const found = new Set();
  walk(syntax(source), (n, parents) => {
    if (!originPredicate(n)) return;
    // A decoder may combine frame.from with dataType before binding the flag.
    const binding = n.type === 'BinaryExpression' ? parents.findLast((p) => p.type !== 'LogicalExpression') : parents.at(-1);
    if (originBinding(n, binding)) return;
    const guards = parents.filter((p) => p.type === 'IfStatement' || p.type === 'ConditionalExpression');
    for (const guard of guards.reverse()) {
      const types = [];
      walk(guard.test, (expr) => {
        if (expr.type !== 'BinaryExpression' || expr.operator !== '===') return;
        const pair = [expr.left, expr.right];
        const literal = pair.find((x) => typeof x.value === 'string' && x.value !== 'message');
        if (literal && pair.some((x) => key(unwrap(x)) === 'type')) types.push(literal.value);
      });
      if (types.length) { types.forEach((v) => found.add(v)); return; }
    }
    for (const p of parents) {
      if (p.type === 'SwitchCase' && typeof p.test?.value === 'string'
          && key(unwrap(parents[parents.indexOf(p) - 1]?.discriminant)) === 'type') {
        found.add(p.test.value); return;
      }
    }
    throw new Error(`${file}:${n.loc.start.line}: classify new server-origin receiver gate`);
  });
  return found;
}

function protocolConstants(source) {
  let result;
  walk(syntax(source), (node) => {
    if (node.type !== 'VariableDeclarator' || name(node.id) !== 'EVENT_TYPES') return;
    result = new Map(node.init.arguments[0].properties.map((p) => [name(p.key), p.value.value]));
  });
  if (!result?.size) throw new Error('protocol.js: EVENT_TYPES literal missing');
  return result;
}

// A local syntax check, not a general interprocedural points-to analysis.
// Resolve common lexical aliases but never execute any of the inspected code.
export function checkServerFrameSends(source, file, types, constants) {
  const scopes = new Map();
  const constructed = new Map(), inspected = new Set();
  const findings = [];
  const verified = new Set();
  let calls = 0;
  walk(syntax(source), (n, parents) => {
    const stack = parents.map((p) => scopes.get(p)).filter(Boolean);
    if (n.type === 'Program' || n.type === 'BlockStatement' || /Function/.test(n.type)) {
      const scope = new Map();
      scopes.set(n, scope);
      function bind(p) {
        if (p.type === 'Identifier') scope.set(p.name, null);
        if (p.type === 'AssignmentPattern') {
          bind(p.left);
          if (p.left.type === 'Identifier') scope.set(p.left.name, p.right);
        }
        if (p.type === 'ObjectPattern') for (const field of p.properties) if (field.value) bind(field.value);
      }
      for (const p of n.params ?? []) bind(p);
    }
    if (n.type === 'VariableDeclarator' && stack.length) {
      const scope = stack.at(-1);
      if (n.id.type === 'Identifier') scope.set(n.id.name, n.init);
      if (n.id.type === 'ObjectPattern') for (const p of n.id.properties) {
        if (p.value?.type === 'Identifier') scope.set(p.value.name, {type:'MemberExpression', object:n.init, property:p.key, computed:p.computed});
      }
    }
    if (!['CallExpression', 'ObjectExpression', 'Property'].includes(n.type)) return;
    function resolve(node, seen = new Set()) {
      if (node?.type !== 'Identifier' || seen.has(node.name)) return unwrap(node);
      seen.add(node.name);
      const scope = stack.findLast((s) => s.has(node.name));
      return scope?.get(node.name) ? resolve(scope.get(node.name), seen) : node;
    }
    const symbol = (node) => name(resolve(node)) || key(resolve(node));
    if (n.type === 'Property') {
      if (parents.at(-1)?.type === 'ObjectExpression' && name(n.key) === 'sendToUser' && symbol(n.value) === 'sendToGroup') {
        findings.push(`${file}:${n.loc.start.line}: sendToUser dependency is wired to sendToGroup`);
      }
      return;
    }
    function ruleFor(env) {
      const builder = env?.type === 'CallExpression' && symbol(env.callee) === 'buildEnvelope';
      const typeNode = resolve(builder ? env.arguments[0] : prop(env, 'type'));
      const type = typeNode?.type === 'Literal' ? typeNode.value : constants.get(key(typeNode));
      if (!types.has(type)) return null;
      const payload = resolve(builder ? env.arguments[1] : prop(env, 'payload'));
      // Only these payload modes require server origin for the intended behavior.
      if (type === 'turn.start' && !prop(payload, 'queuePressure')) return null;
      if (type === 'turn.cancel' && resolve(prop(payload, 'reason'))?.value !== 'work_order_stop') return null;
      return type;
    }
    const produced = ruleFor(n);
    if (produced) constructed.set(n, produced);
    if (n.type !== 'CallExpression') return;
    const options = resolve(n.arguments[0]);
    const message = prop(options, 'message');
    if (!message) return;
    const send = symbol(n.callee);
    if (!['sendToGroup', 'sendToUser'].includes(send) && !prop(options, 'group') && !prop(options, 'userId')) return;
    calls++;
    const env = resolve(message);
    let rule = ruleFor(env);
    if (rule) inspected.add(env);

    // This dispatcher receives an opaque/durable envelope. Prove that its
    // ordinary group branch excludes pressure, even if the user arm is deleted.
    if (parents.some((p) => p.type === 'FunctionDeclaration' && name(p.id) === 'dispatchTurnStartReliably')) {
      const pressureAbsent = parents.some((p, index) => {
        if (!['IfStatement', 'ConditionalExpression'].includes(p.type) || parents[index + 1] !== p.alternate && n !== p.alternate) return false;
        const test = unwrap(p.test);
        return key(test) === 'queuePressure' && key(test.object) === 'payload'
          && name(test.object.object) === name(message) && message.type === 'Identifier';
      });
      if (!pressureAbsent) rule = 'turn.start';
    }
    if (!rule) return;
    const user = resolve(prop(options, 'userId'));
    const hostUser = user?.type === 'CallExpression' && symbol(user.callee) === 'hostGroup' && user.arguments.length === 1
      || user?.type === 'TemplateLiteral' && user.expressions.length === 1 && user.quasis[0].value.cooked === 'host:' && !user.quasis[1].value.cooked
      || user?.type === 'Literal' && typeof user.value === 'string' && /^host:[\w.-]+$/.test(user.value);
    if (send !== 'sendToUser' || !hostUser) {
      findings.push(`${file}:${n.loc.start.line}: ${rule} requires sendToUser(host:<id>), not ${send || 'unknown sender'} with ${prop(options, 'group') ? 'group' : 'unverified recipient'}`);
    } else verified.add(rule);
  });
  // Don't let a second opaque wrapper hide behind a valid send of the same type.
  for (const [node, rule] of constructed) if (!inspected.has(node)) {
    findings.push(`${file}:${node.loc.start.line}: no verifiable transport for constructed ${rule}`);
  }
  return { calls, findings, verified };
}

export function verifyServerFrameDelivery(repoRoot) {
  const read = (file) => fs.readFileSync(path.join(repoRoot, file), 'utf8');
  function* sources(dir) {
    for (const entry of fs.readdirSync(path.join(repoRoot, dir), { withFileTypes: true })) {
      const file = `${dir}/${entry.name}`;
      if (entry.isDirectory()) yield* sources(file);
      else if (/\.[cm]?js$/.test(file)) yield file;
    }
  }
  const types = new Set();
  for (const adapter of fs.readdirSync(path.join(repoRoot, 'adapters'), { withFileTypes: true })) {
    if (!adapter.isDirectory()) continue;
    const dir = `adapters/${adapter.name}${adapter.name === 'shared' ? '' : '/src'}`;
    if (!fs.existsSync(path.join(repoRoot, dir))) continue;
    for (const file of sources(dir)) for (const type of receiverTypes(read(file), file)) types.add(type);
  }
  if (!types.size) throw new Error('adapters: no server-origin receiver gates found');
  const constants = protocolConstants(read('api/src/lib/protocol.js'));
  const findings = [], verified = new Set();
  let files = 0, calls = 0;
  for (const file of sources('api/src')) {
    const result = checkServerFrameSends(read(file), file, types, constants);
    files++; calls += result.calls;
    findings.push(...result.findings);
    for (const event of result.verified) verified.add(event);
  }
  for (const type of types) if (!verified.has(type)) findings.push(`api/src: no verified host-user send for receiver gate ${type}`);
  if (findings.length) throw new Error(findings.join('\n'));
  return { files, calls, types: [...verified].sort() };
}
