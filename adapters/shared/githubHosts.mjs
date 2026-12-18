const LOGIN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,38}$/;
const TOKEN = /^[a-zA-Z0-9_]{20,255}$/;
const YAML_FIELD = /^( *)(['"]?)([\w.-]+)\2:(?: +|$)(.*)$/;
const indentOf = (line) => /^ */.exec(line)[0].length;

function yamlMapping(lines, indent = lines.length ? indentOf(lines[0]) : 0) {
  const fields = new Map();
  for (let cursor = 0; cursor < lines.length;) {
    const field = YAML_FIELD.exec(lines[cursor++]);
    if (field?.[1].length !== indent || fields.has(field[3])) return;
    const start = cursor;
    while (cursor < lines.length && indentOf(lines[cursor]) > indent) cursor++;
    fields.set(field[3], { value: field[4], children: lines.slice(start, cursor) });
  }
  return fields;
}

function yamlBlock(field) {
  if (!field || (field.value === '{}' && !field.children.length)) return new Map();
  if (!field.value) return yamlMapping(field.children);
}

function yamlScalar(field) {
  if (!field) return;
  if (field.children.length) return null;
  if (['', "''", '""'].includes(field.value)) return '';
  return /^(['"]?)([\w-]+)\1$/.exec(field.value)?.[2] ?? null;
}

function activeCredential(login, hostToken, userToken) {
  if (typeof login !== 'string' || !LOGIN.test(login)) return;
  const valid = (token) => token === undefined || token === '' || (typeof token === 'string' && TOKEN.test(token));
  // gh prefers the host token, then the active user's entry. A disagreement is not a format-only change.
  if (!valid(hostToken) || !valid(userToken) || (hostToken && userToken && hostToken !== userToken)) return;
  const token = hostToken || userToken;
  if (token) return { login, token };
}

function parseYaml(text) {
  // Only gh's plain block mappings and simple scalars are accepted, not YAML aliases or custom tags.
  const lines = text.split(/\r?\n/).filter((line) => !/^\s*(?:#.*)?$/.test(line))
    .map((line) => line.replace(/ +#.*$/, '').trimEnd());
  const root = yamlMapping(lines, 0);
  const host = root && yamlBlock(root.get('github.com'));
  const login = yamlScalar(host?.get('user'));
  if (typeof login !== 'string' || !LOGIN.test(login)) return;
  const users = yamlBlock(host.get('users'));
  const active = users && yamlBlock(users.get(login));
  if (active) return activeCredential(login, yamlScalar(host.get('oauth_token')), yamlScalar(active.get('oauth_token')));
}

const jsonField = (record, key) => record && typeof record === 'object' && Object.hasOwn(record, key) ? record[key] : undefined;

function hasDuplicateJsonKeys(text) {
  // gh looks up the first matching key; JSON.parse uses the last. Reject ambiguity.
  const scopes = [];
  for (const [part, quoted, colon] of text.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}]/g)) {
    if (part === '{') scopes.push(new Set());
    else if (part === '}') scopes.pop();
    else if (colon) {
      const key = JSON.parse(quoted);
      if (scopes.at(-1).has(key)) return true;
      scopes.at(-1).add(key);
    }
  }
  return false;
}

export function parseGitHubHosts(data) {
  const text = data?.toString('utf8').replace(/^\uFEFF/, '');
  if (!text) return;
  let doc;
  try { doc = JSON.parse(text); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return parseYaml(text);
  }
  if (hasDuplicateJsonKeys(text)) return;
  const host = jsonField(doc, 'github.com');
  const login = jsonField(host, 'user');
  const active = typeof login === 'string' ? jsonField(jsonField(host, 'users'), login) : undefined;
  return activeCredential(login, jsonField(host, 'oauth_token'), jsonField(active, 'oauth_token'));
}
