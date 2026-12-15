import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { auditedTestDigests, opaqueTests } from './local-ci-api-opaque.mjs';
import { parse } from './vendor/acorn/acorn.mjs';

export const apiTestFile = /^api\/test\/[\w-]+\.test\.js$/;
const apiModule = /\.(?:js|cjs|mjs)$/;
const apiTreeFile = /^api\/(?:src|test)\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*$/;
const manifests = ['package.json', 'package-lock.json', 'api/package.json', 'api/package-lock.json'];
const scopes = ['api/src', 'api/test'];
const opaqueNames = new Set(['createRequire', 'getBuiltinModule', 'register', 'registerHooks',
  '_load', '_compile', 'readFileSync', 'readFile', 'eval', 'Function']);

export function apiPathKey(file, platform = process.platform) {
  const normalized = file.replaceAll('\\', '/').replace(/^\.\/+/, '');
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function isApiGraphInput(file) {
  return typeof file === 'string' && (manifests.includes(file) || apiTreeFile.test(file));
}

export function isApiGraphChange(file) {
  return apiTestFile.test(file) || (apiTreeFile.test(file) && file.startsWith('api/src/') && apiModule.test(file));
}

export function apiGraphInputs(root) {
  const inputs = new Map();
  const add = (file) => {
    const key = apiPathKey(file);
    if (!isApiGraphInput(file) || inputs.has(key)) throw new Error(`unsupported or ambiguous API input: ${file}`);
    inputs.set(key, file);
  };
  const inspect = (file) => fs.lstatSync(path.join(root, file), { throwIfNoEntry: false });
  const visit = (dir) => {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const file = `${dir}/${entry.name}`;
      const name = apiPathKey(entry.name);
      if (name === 'package.json' || name === 'node_modules') throw new Error(`nested package scope: ${file}`);
      if (entry.isDirectory() && /^[\w-][\w.-]*$/.test(entry.name)) visit(file);
      else if (entry.isFile()) add(file);
      else throw new Error(`unsupported API input: ${file}`);
    }
  };
  for (const file of manifests) if (inspect(file)) add(file);
  for (const dir of scopes) {
    const stat = inspect(dir);
    if (!stat) continue;
    if (!stat.isDirectory()) throw new Error(`unsupported API directory: ${dir}`);
    visit(dir);
  }
  return [...inputs.values()].sort();
}

function identifier(node, name) {
  return node?.type === 'Identifier' && node.name === name;
}

function memberName(node) {
  return node.computed ? node.property.value : node.property.name;
}

function staticLoads(source, sourceType, auditedStub) {
  const read = (mode) => parse(source, { ecmaVersion: 'latest', sourceType: mode, allowHashBang: true });
  let tree;
  try {
    if (sourceType) tree = read(sourceType);
    else {
      try { tree = read('commonjs'); } catch { tree = read('module'); }
    }
  } catch (error) {
    throw new Error(`AST parse error: ${error.message}`);
  }
  const loads = [];
  const staticLoad = (argument, kind, name) => {
    const value = argument?.type === 'Literal' ? argument.value
      : argument?.type === 'TemplateLiteral' && !argument.expressions.length ? argument.quasis[0].value.cooked : null;
    if (typeof value !== 'string') throw new Error(`dynamic ${name}`);
    loads.push([value, kind]);
  };
  const visit = (node, parent) => {
    const { type } = node;
    if (type === 'ImportExpression') staticLoad(node.source, 'esm', 'import');
    if (['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration'].includes(type) && node.source) {
      staticLoad(node.source, 'esm', 'import/export');
    }
    if (type === 'CallExpression') {
      const callee = node.callee;
      const name = identifier(callee, 'require') ? 'require'
        : callee.type === 'MemberExpression' && identifier(callee.object, 'require') &&
          memberName(callee) === 'resolve' ? 'require.resolve' : null;
      if (name) {
        if (node.arguments.length !== 1 || node.optional || callee.optional) throw new Error(`dynamic ${name}`);
        staticLoad(node.arguments[0], 'cjs', name);
        return;
      }
    }
    if (type === 'MemberExpression') {
      const name = memberName(node);
      if (auditedStub && name === '_load' && identifier(node.object, 'Module')) return;
      if (name === 'require' || opaqueNames.has(name)) throw new Error(`opaque loader access: ${name}`);
    }
    if (type === 'Identifier') {
      if (identifier(node, 'require') || opaqueNames.has(node.name)) throw new Error(`opaque loader access: ${node.name}`);
      if (identifier(node, 'module') && !(parent?.type === 'MemberExpression' &&
          (parent.object !== node || memberName(parent) === 'exports'))) throw new Error('opaque module access');
    }
    if (type === 'MetaProperty' && identifier(node.meta, 'import') &&
        !(parent?.type === 'MemberExpression' && ['url', 'filename', 'dirname'].includes(memberName(parent)))) {
      throw new Error('opaque import.meta access');
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) if (child?.type) visit(child, node);
      } else if (value?.type) visit(value, node);
    }
  };
  visit(tree);
  return loads;
}

function manifest(entries, file) {
  if (!entries.has(file)) return {};
  const data = JSON.parse(entries.get(file).bytes.toString('utf8'));
  if (!data || typeof data !== 'object' || Array.isArray(data) || data.imports !== undefined ||
      data.exports !== undefined || (data.type !== undefined && !['commonjs', 'module'].includes(data.type))) {
    throw new Error(`unsupported package scope: ${file}`);
  }
  return data;
}

function resolve(specifier, kind, file, paths, dependencies, platform, auditedStub) {
  const fail = (reason) => { throw new Error(`${reason}: ${JSON.stringify(specifier)}`); };
  const builtinName = specifier.replace(/^node:/, '');
  if (['vm', 'fs', 'fs/promises'].includes(builtinName) || (builtinName === 'module' && !auditedStub)) fail('opaque loader');
  if (isBuiltin(specifier)) return;
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
    if (dependencies.has(specifier)) return;
    fail('unresolved package or path alias');
  }
  if (!/^[\w./-]+$/.test(specifier)) fail('unsupported relative specifier');
  const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));
  const candidates = kind === 'esm' ? [target]
    : [...(specifier.endsWith('/') ? [] : ['', '.js', '.json', '.node'].map((ext) => target + ext)),
      ...['index.js', 'index.json', 'index.node'].map((name) => path.posix.join(target, name))];
  const resolved = candidates.map((candidate) => paths.get(apiPathKey(candidate, platform))).find(Boolean);
  if (!resolved || (!apiModule.test(resolved) && !resolved.endsWith('.json'))) fail('unresolved API dependency');
  return resolved;
}

export function selectApiGraphTests(entries, changed, platform = process.platform) {
  const key = (file) => apiPathKey(file, platform);
  const paths = new Map([...entries.keys()].map((file) => [key(file), file]));
  if (paths.size !== entries.size) throw new Error('ambiguous API path casing');
  const parentPackage = manifest(entries, 'package.json');
  const localPackage = manifest(entries, 'api/package.json');
  const dependencies = new Set(Object.keys(localPackage.dependencies ?? {}));
  const defaultMode = localPackage.type ?? (entries.has('api/package.json') ? undefined : parentPackage.type);
  const tests = new Set();
  const mandatory = new Set();
  const reverse = new Map();
  const relevant = changed.map((file) => {
    const canonical = paths.get(key(file));
    if (!canonical || !isApiGraphChange(canonical)) {
      throw new Error(`change is outside the audited API graph: ${file}`);
    }
    return canonical;
  });
  for (const [file, { bytes }] of entries) {
    if (!apiModule.test(file)) continue;
    if (apiTestFile.test(file)) tests.add(file);
    const source = bytes.toString('utf8');
    const pin = auditedTestDigests.get(file);
    if (pin) {
      const digest = createHash('sha256').update(source.replaceAll('\r\n', '\n')).digest('hex');
      if (relevant.includes(file) || pin !== digest) throw new Error(`audited API test changed: ${file}`);
      if (opaqueTests.has(file)) {
        mandatory.add(file);
        continue;
      }
    }
    try {
      const mode = file.endsWith('.mjs') ? 'module' : file.endsWith('.cjs') ? 'commonjs' : defaultMode;
      for (const [specifier, kind] of staticLoads(source, mode, Boolean(pin))) {
        const dependency = resolve(specifier, kind, file, paths, dependencies, platform, Boolean(pin));
        if (!dependency) continue;
        if (!reverse.has(dependency)) reverse.set(dependency, new Set());
        reverse.get(dependency).add(file);
      }
    } catch (error) {
      throw new Error(`${file}: ${error.message}`);
    }
  }
  const affectedTests = (seeds) => {
    const affected = new Set();
    const visited = new Set(seeds);
    for (const node of visited) {
      if (tests.has(node)) affected.add(node);
      for (const consumer of reverse.get(node) ?? []) visited.add(consumer);
    }
    return affected;
  };
  const selected = affectedTests(mandatory);
  for (const file of relevant) {
    const affected = affectedTests([file]);
    if (!affected.size) throw new Error(`no affected API tests for ${file}`);
    for (const test of affected) selected.add(test);
  }
  return { apiFiles: [...selected].sort(), relevant };
}
