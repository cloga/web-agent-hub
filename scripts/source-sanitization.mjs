const windowsPaths = new Set([
  '//server/share/verify.log',
  'c:/a/web-agent-hub',
  'c:/absolute.mjs',
  'c:/b/web-agent-hub',
  'c:/bin',
  'c:/bin/git.exe',
  'c:/code/other',
  'c:/code/portal',
  'c:/code/web-agent-hub',
  'c:/corporate.npmrc',
  'c:/custom/copilot.exe',
  'c:/custom/git.exe',
  'c:/demo',
  'c:/different',
  'c:/dotnet/sdk',
  'c:/evil/spoofed',
  'c:/example/workspace',
  'c:/gh',
  'c:/global.npmrc',
  'c:/host-checkout',
  'c:/live profile',
  'c:/local',
  'c:/local/github-copilot-git-2.56.1/cmd/git.exe',
  'c:/local/github-copilot-git-2.9.0/cmd/git.exe',
  'c:/local/programs/git/cmd/git.exe',
  'c:/long/',
  'c:/other',
  'c:/private',
  'c:/program files',
  'c:/program files (x86)',
  'c:/program files (x86)/git/cmd',
  'c:/program files (x86)/git/cmd/git.exe',
  'c:/program files/copilot/copilot-runtime.exe',
  'c:/program files/git/cmd',
  'c:/program files/git/cmd/git.exe',
  'c:/program files/microsoft sdks/azure/cli2',
  'c:/project',
  'c:/proxy/web-agent-hub',
  'c:/repo',
  'c:/repo/',
  'c:/repo/other-repo',
  'c:/repo/scripts/verify.ps1',
  'c:/repo/verify.ps1',
  'c:/repo/web-agent-hub',
  'c:/repos/alpha',
  'c:/room-workspace',
  'c:/safe-workspace',
  'c:/secret-workspace',
  'c:/secret/local/path',
  'c:/secret/local/path/fix.diff',
  'c:/tools/copilot.exe',
  'c:/tools/copilot/.exe',
  'c:/users/alice/private-repo',
  'c:/users/alice/projects/',
  'c:/users/alice/web-agent-hub',
  'c:/users/demo/repo',
  'c:/users/example-owner/web-agent-hub',
  'c:/users/kid/work',
  'c:/users/mom/other-repo',
  'c:/users/owner/other-repo',
  'c:/users/owner/web-agent-hub',
  'c:/users/private',
  'c:/users/u/appdata/local/copilot/pkg/win32-x64/1.0.125-0/prebuilds/win32-x64/copilot-runtime.exe',
  'c:/windows',
  'c:/windows/system32',
  'c:/windowsapps/python.exe',
  'c:/work/engineering-toolkit',
  'c:/work/example-portal',
  'c:/work/other',
  'c:/work/repo',
  'c:/work/second',
  'c:/work/visible',
  'c:/work/web-agent-hub',
  'c:/workspaces',
  'c:/workspaces/wife',
  'd:/repos/portal',
  'd:/web-agent-hub',
  'd:/work',
  'd:/work/web-agent-hub',
]);

const windowsNamespace = /(?:\\{2,}|\/{2,})[?.][\\/]+[^\s\\/"'`<>|?*]/u;
const uncHost = String.raw`[\p{L}\p{N}][\p{L}\p{N}_.-]*`;
const uncShare = String.raw`(?=[^\r\n\t\\/"'\x60<>|?*:])`;
const windowsPathStart = new RegExp([
  String.raw`\b[a-z]:(?:\\+|\/)(?!\/)`,
  String.raw`(?<=file:)(?:\/{2}|\/{4,})${uncHost}\/${uncShare}`,
  String.raw`(?<![\w\\/:])(?:\\{2}${uncHost}(?:\/|\\(?!\\))|\\{4,}${uncHost}(?:\/|\\{2,})|\/{2}${uncHost}[\\/]+)${uncShare}`,
].join('|'), 'giu');
const webUrl = /https?:\/\/[^\s"`<>\\]+/gi;
const rules = [
  ['azure-subscription-id', /\/subscriptions\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i],
  ['internal-corp-domain', /\b[a-z0-9.-]+\.corp\.microsoft\.com\b/i],
  ['personal-email', /\b[\w.+-]+@(?:gmail|microsoft)\.com\b/i],
  ['private-key', /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/],
  ['github-token', /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/],
  ['azure-account-key', /\b(?:AccountKey|SharedAccessKey|AccessKey)=[A-Za-z0-9+/]{40,}={0,2}\b/i],
];

function forbiddenTerms(env) {
  const raw = env.HUB_EXPORT_EXTRA_FORBIDDEN_TERMS?.trim();
  if (!raw) return [];
  let terms;
  try {
    terms = JSON.parse(raw);
  } catch {
    throw new Error('HUB_EXPORT_EXTRA_FORBIDDEN_TERMS must be a JSON array of nonempty literal strings.');
  }
  if (!Array.isArray(terms) || terms.some((term) => typeof term !== 'string' || !term.trim() || /[\r\n]/.test(term))) {
    throw new Error('HUB_EXPORT_EXTRA_FORBIDDEN_TERMS must be a JSON array of nonempty literal strings.');
  }
  return terms.map((term) => term.trim().toLowerCase());
}

function findPathRules(file, forbidden) {
  const found = rules.filter(([, regex]) => regex.test(file)).map(([ruleId]) => ruleId);
  if (forbidden.some((term) => file.toLowerCase().includes(term))) found.push('instance-term');
  return found;
}

export function redactSourcePath(file, env = process.env) {
  return findPathRules(file, forbiddenTerms(env)).length ? '[redacted path]' : file;
}

function closingQuote(text, quote) {
  for (let at = text.indexOf(quote); at !== -1; at = text.indexOf(quote, at + 1)) {
    let start = at;
    while (text[start - 1] === '\\') start--;
    if ((at - start) % 2 === 0) return at;
  }
  return -1;
}

function hasUnexpectedWindowsPath(line) {
  if (windowsNamespace.test(line)) return true;
  let end = 0;
  for (const match of line.matchAll(windowsPathStart)) {
    if (match.index < end) continue;
    const root = match[0];
    const before = line.slice(0, match.index);
    const prefix = /(['"`])(?:[\w.-]+=)?(?:file:\/*)?$/i.exec(before)?.[1];
    const tail = line.slice(match.index + root.length);
    const quote = prefix ? closingQuote(tail, prefix) : -1;
    const interpolation = prefix === '`' ? tail.indexOf('${') : -1;
    const delimiters = [quote, tail.search(/[\t"<>|?*]/), interpolation].filter((offset) => offset >= 0);
    const body = delimiters.length ? tail.slice(0, Math.min(...delimiters)) : tail;
    end = match.index + root.length + body.length;
    const candidate = root + body.trimEnd();
    const path = candidate.replace(/^[\\/]{2,}/, '//').replace(/\\+/g, '/').toLowerCase();
    if (!windowsPaths.has(path)) return true;
  }
  return false;
}

function hasSasSignature(line) {
  for (const [url] of line.matchAll(webUrl)) {
    const queryStart = url.indexOf('?');
    if (queryStart < 0) continue;
    const query = url.slice(queryStart + 1).split('#', 1)[0].replace(/[')]+$/, '').replace(/&amp;/gi, '&');
    if ([...new URLSearchParams(query)].some(([key, value]) => key.toLowerCase() === 'sig' && value)) return true;
  }
  return false;
}

export function scanSourceText(file, content, env = process.env) {
  const forbidden = forbiddenTerms(env);
  const findings = [];
  const pathRules = findPathRules(file, forbidden);
  const label = pathRules.length ? '[redacted path]' : file;
  const add = (ruleId, line) => findings.push({ file: label, line, ruleId });
  for (const ruleId of pathRules) add(ruleId, 0);
  const lines = content.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const number = index + 1;
    for (const [ruleId, regex] of rules) {
      if (regex.test(line)) add(ruleId, number);
    }
    if (forbidden.length) {
      const literal = line.toLowerCase().replace(/\\([./@])/g, '$1');
      if (forbidden.some((term) => literal.includes(term))) add('instance-term', number);
    }
    if (hasSasSignature(line)) add('azure-sas-url', number);
    if (hasUnexpectedWindowsPath(line)) add('local-windows-path', number);
  }
  return findings;
}
