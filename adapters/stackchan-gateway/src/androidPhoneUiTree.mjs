import { inspectElementRisk, PHONE_ERRORS } from './androidPhoneGuard.mjs';

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function malformed() {
  throw new SyntaxError(PHONE_ERRORS.UI_UNAVAILABLE);
}

function decode(value) {
  return value.replace(/&(?:([a-z]+)|#(x[\da-fA-F]+|\d+));|&/g, (_, name, number) => {
    if (Object.hasOwn(ENTITIES, name)) return ENTITIES[name];
    if (!number) malformed();
    const code = number.startsWith('x') ? Number.parseInt(number.slice(1), 16) : Number(number);
    if (!code || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) malformed();
    return String.fromCodePoint(code);
  });
}

function attributes(raw) {
  const attrs = Object.create(null);
  const attr = /\s+([\w:-]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y;
  let end = 0;
  for (let m; (m = attr.exec(raw));) {
    if (Object.hasOwn(attrs, m[1])) malformed();
    attrs[m[1]] = decode(m[2] ?? m[3]);
    end = attr.lastIndex;
  }
  if (raw.slice(end).trim()) malformed();
  return attrs;
}

function parseBounds(value) {
  const match = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(value);
  if (!match) malformed();
  const coords = match.slice(1).map(Number);
  if (!coords.every(Number.isSafeInteger)) malformed();
  const [x1, y1, x2, y2] = coords;
  return { x1, y1, x2, y2, width: x2 - x1, height: y2 - y1,
    cx: Math.floor((x1 + x2) / 2), cy: Math.floor((y1 + y2) / 2) };
}

function makeNode(attrs, parent) {
  const bounds = parseBounds(attrs.bounds);
  for (const key of ['password', 'enabled', 'focused', 'clickable', 'editable', 'visible-to-user']) {
    if (attrs[key] !== undefined && !['true', 'false'].includes(attrs[key])) malformed();
  }
  const element = {
    parent, bounds, text: attrs.text || '', contentDesc: attrs['content-desc'] || '',
    resourceId: attrs['resource-id'] || '', class: attrs.class || '', package: attrs.package || '',
    clickable: attrs.clickable === 'true', enabled: attrs.enabled !== 'false',
    checkable: attrs.checkable === 'true', checked: attrs.checked === 'true', focused: attrs.focused === 'true',
    scrollable: attrs.scrollable === 'true', password: attrs.password === 'true',
    editable: attrs.editable === 'true' || /EditText$/.test(attrs.class),
    hidden: parent?.hidden || attrs['visible-to-user'] === 'false',
  };
  element.risk = inspectElementRisk(element);
  if (element.risk.code === PHONE_ERRORS.PASSWORD || parent?.risk.code === PHONE_ERRORS.PASSWORD) {
    element.risk = parent?.risk.code === PHONE_ERRORS.PASSWORD ? parent.risk : element.risk;
    element.text = '';
    element.contentDesc = '';
  }
  element.visible = !element.hidden && bounds.width > 0 && bounds.height > 0;
  element.relevant = element.visible && Boolean(element.text || element.contentDesc || element.clickable ||
    element.scrollable || element.editable || element.password || !element.risk.ok);
  return element;
}

// Accept only the uiautomator hierarchy grammar, not DTDs, custom entities or partial dumps.
function readHierarchy(xml) {
  if (typeof xml !== 'string' || xml.length > 4 * 1024 * 1024) malformed();
  const source = xml.trim().replace(/^<\?xml\s+[^?]*\?>\s*/, '')
    .replace(/\s*UI hier(?:chary|archy) dumped to: \/dev\/tty$/, '');
  const tag = /\s*<(\/?)(hierarchy|node)((?:[^<>"']|"[^"<]*"|'[^'<]*')*?)(\/?)>/y;
  const nodes = [], stack = [];
  let rotation;
  for (let m; (m = tag.exec(source));) {
    const [, close, name, raw, empty] = m;
    if (name === 'hierarchy') {
      if (close) {
        if (rotation === undefined || stack.length || raw.trim() || empty || tag.lastIndex !== source.length || !nodes.length) malformed();
        return { nodes, rotation };
      }
      if (rotation !== undefined || empty) malformed();
      const value = attributes(raw).rotation ?? '0';
      if (!/^[0-3]$/.test(value)) malformed();
      rotation = Number(value);
    } else if (close) {
      if (empty || raw.trim() || !stack.pop()) malformed();
    } else {
      if (rotation === undefined || nodes.length >= 10_000 || stack.length >= 128) malformed();
      const node = makeNode(attributes(raw), stack.at(-1));
      nodes.push(node);
      if (!empty) stack.push(node);
    }
  }
  malformed();
}

function role(element) {
  if (element.editable) return 'input';
  if (element.checkable || /Switch|CheckBox|RadioButton|ToggleButton/.test(element.class)) return 'switch';
  if (element.clickable || /Button$/.test(element.class)) return 'button';
  return element.scrollable ? 'scroll' : 'text';
}

function format(element) {
  const { ref, text, contentDesc, resourceId, bounds, checked, focused, enabled } = element;
  const kind = role(element);
  const label = element.risk.code === PHONE_ERRORS.PASSWORD ? '[redacted]' :
    (text || contentDesc || resourceId.split('/').at(-1)).replace(/\s+/g, ' ').trim();
  const parts = [ref, kind];
  if (label) parts.push(JSON.stringify(label.length > 64 ? `${label.slice(0, 63)}…` : label));
  if (kind === 'switch') parts.push(checked ? 'on' : 'off');
  else if (checked) parts.push('(checked)');
  if (kind === 'button' || kind === 'scroll') parts.push(`[${bounds.cx},${bounds.cy}]`);
  if (focused) parts.push('(focused)');
  if (!enabled) parts.push('(disabled)');
  return parts.join(' ');
}

export function parseUiTree(xml, { limit = 120, previous } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 10_000) throw new RangeError('Invalid UI element limit');
  const { nodes, rotation } = readHierarchy(xml);
  // The display limit must never truncate hit testing or a button's nested risk label.
  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i];
    const risk = node.risk.ok ? node.childRisk : node.risk;
    if (risk && node.parent && !node.hidden) node.parent.childRisk = risk;
  }
  const elements = nodes.filter(node => node.relevant);
  const truncated = elements.length > limit;
  if (truncated) elements.length = limit;
  const counts = new Map();
  const refs = new Map(previous?.elements.map(e => [e.identity, e.ref]));
  const used = new Set();
  for (const element of elements) {
    const { package: pkg, class: cls, resourceId, bounds } = element;
    const key = JSON.stringify([pkg, cls, resourceId || bounds]);
    const count = counts.get(key) || 0;
    counts.set(key, count + 1);
    element.identity = `${key}:${count}`;
    element.ref = refs.get(element.identity);
    if (element.ref) used.add(element.ref);
  }
  let index = 1;
  for (const element of elements) {
    if (!element.ref) {
      while (used.has(`@e${index}`)) index++;
      element.ref = `@e${index++}`;
    }
  }
  return { nodes, elements, rotation, truncated, tree: elements.map(format).join('\n') };
}

export function diffUiSnapshots(prev, next) {
  const old = new Map(prev.elements.map(e => [e.identity, e]));
  const changes = [];
  for (const element of next.elements) {
    const prior = old.get(element.identity);
    if (!prior) changes.push(`+ ${format(element)}`);
    else if (format(prior) !== format(element)) changes.push(`~ ${format(element)}`);
    old.delete(element.identity);
  }
  return [...Array.from(old.values(), e => `- ${format(e)}`), ...changes].join('\n');
}

export function findElementByRef(snapshot, ref) {
  return typeof ref === 'string' ? snapshot?.elements.find(e => e.ref === ref) : undefined;
}

export function elementsAtPoint(snapshot, x, y) {
  return snapshot.nodes.filter(({ relevant, bounds: b }) =>
    relevant && b.x1 <= x && x < b.x2 && b.y1 <= y && y < b.y2);
}

export function findElementAtPoint(snapshot, x, y) {
  const area = e => e.bounds.width * e.bounds.height;
  return elementsAtPoint(snapshot, x, y).reduce((best, e) => !best || area(e) < area(best) ? e : best, undefined);
}
