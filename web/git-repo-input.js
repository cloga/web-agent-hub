(() => {
  'use strict';

  const control = /[\x00-\x1f\x7f-\x9f]/;
  const githubAddress = /^(https:\/\/(?:www\.)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)?([a-z0-9][a-z0-9-]{0,38})\/(\*|[a-z0-9._-]{1,104})\/?$/i;

  function parseGithub(value, wildcard = false) {
    if (typeof value !== 'string' || value.length > 1024 || control.test(value)) return null;
    const input = value.trim();
    const match = githubAddress.exec(input);
    if (!match) return null;
    const [, prefix = '', owner, rawName] = match;
    if (rawName === '*') {
      return wildcard && !prefix && !input.endsWith('/') ? { repo: `${owner.toLowerCase()}/*` } : null;
    }
    const name = rawName.replace(/\.git$/i, '');
    if (!name || name.length > 100 || name === '.' || name.includes('..') || /\.git$/i.test(name)) return null;
    const transport = /^ssh:/i.test(prefix) ? 'ssh://git@github.com/'
      : /^git@/i.test(prefix) ? 'git@github.com:' : 'https://github.com/';
    return { repo: `${owner}/${name}`.toLowerCase(), url: `${transport}${owner}/${name}.git`, repoName: name };
  }

  function normalizeGithub(value, wildcard = false) {
    return parseGithub(value, wildcard)?.repo || '';
  }

  function parse(raw) {
    const text = String(raw || '');
    const input = text.trim();
    const invalid = () => ({ error: '仓库地址格式不合法，请使用 owner/repo 或完整 Git 地址。' });
    if (control.test(text) || text.length > 1024) return invalid();
    if (!input) return null;
    const adoHttps = /^https:\/\/(?:[a-z0-9][a-z0-9._-]{0,99}@)?(?:dev\.azure\.com\/([^/]+)|([a-z0-9-]+)\.visualstudio\.com(?:\/DefaultCollection)?)\/([^/]+)\/_git\/([^/]+)\/?$/i.exec(input);
    const adoSsh = /^(ssh:\/\/)?([a-z0-9-]+)@(ssh\.dev\.azure\.com|vs-ssh\.visualstudio\.com)([:/])v3\/([^/]+)\/([^/]+)\/([^/]+)$/i.exec(input);
    const adoKey = /^dev\.azure\.com\/([^/]+)\/([^/]+)\/([^/]+)$/i.exec(input);
    if (adoHttps || adoSsh || adoKey) {
      if (adoHttps?.[2]?.toLowerCase() === 'vs-ssh'
        || /^https:\/\/[^/@]*\.\.[^/@]*@/i.test(input)) return invalid();
      const [org, project, name] = adoKey ? adoKey.slice(1)
        : adoSsh ? adoSsh.slice(5) : [adoHttps[1] || adoHttps[2], adoHttps[3], adoHttps[4]];
      if (!/^[a-z0-9](?:[a-z0-9-]{0,48}[a-z0-9])?$/i.test(org)) return invalid();
      if (adoSsh && (adoSsh[4] !== (adoSsh[1] ? '/' : ':')
        || adoSsh[2].toLowerCase() !== (adoSsh[3].toLowerCase() === 'ssh.dev.azure.com' ? 'git' : org.toLowerCase()))) return invalid();
      try {
        const parts = [decodeURIComponent(project), decodeURIComponent(name).replace(/\.git$/i, '')];
        if (parts.some((part) => !/^[a-z0-9_][a-z0-9_. -]{0,63}$/i.test(part) || /[. ]$|\.\./.test(part))
          || /\.git$/i.test(parts[1])) return invalid();
        return { repo: `dev.azure.com/${org}/${parts.join('/')}`.toLowerCase().replace(/ /g, '%20'), url: input, repoName: parts[1] };
      } catch {
        return invalid();
      }
    }

    if (/[\s"'`$|;&<>()\\?#]/.test(input)) return invalid();
    const github = parseGithub(input);
    if (github) return /\/[a-z0-9]/.test(github.repo) ? github : invalid();

    const scp = /^git@([a-z0-9.-]+):(.+)$/i.exec(input);
    const remote = /^(https:\/\/|ssh:\/\/(?:git@)?)([a-z0-9.-]+)(?::(\d{1,5}))?\/(.+)$/i.exec(input);
    const host = (scp?.[1] || remote?.[2] || '').toLowerCase();
    const isAdoHost = (host) => /^(?:(?:ssh\.)?dev\.azure\.com|[a-z0-9-]+\.visualstudio\.com)$/i.test(host);
    if (host.length > 122 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host)
      || isAdoHost(host) || host === 'github.com' || host === 'www.github.com') return invalid();
    const port = remote?.[3] ? Number(remote[3]) : undefined;
    if (port !== undefined && (port < 1 || port > 65535)) return invalid();
    const parts = (scp?.[2] || remote[4]).replace(/\/$/, '').split('/');
    if (parts.length !== 2) return invalid();
    const [owner, last] = parts;
    const name = last.replace(/\.git$/i, '');
    if ([owner, name].some((part) => !/^[a-z0-9][a-z0-9._-]{0,99}$/i.test(part) || part.includes('..'))) return invalid();
    return { repo: `${host}/${owner}/${name}`.toLowerCase(), url: input, repoName: name };
  }

  function normalize(raw) {
    const parsed = parse(raw);
    if (!parsed?.repo) return parsed;
    return { repo: parsed.repo, url: parsed.url };
  }

  function extractRepoName(raw) {
    return parse(raw)?.repoName?.slice(0, 80) || '';
  }

  window.HubGitRepoInput = { normalize, normalizeGithub, extractRepoName };
})();
