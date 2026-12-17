(() => {
  'use strict';

  function normalize(raw) {
    const text = String(raw || '');
    const input = text.trim();
    if (!input) return null;
    const adoHttps = /^https:\/\/(?:[a-z0-9][a-z0-9._-]{0,99}@)?(?:dev\.azure\.com\/([^/]+)|([a-z0-9-]+)\.visualstudio\.com(?:\/DefaultCollection)?)\/([^/]+)\/_git\/([^/]+)\/?$/i.exec(input);
    const adoSsh = /^(ssh:\/\/)?([a-z0-9-]+)@(ssh\.dev\.azure\.com|vs-ssh\.visualstudio\.com)([:/])v3\/([^/]+)\/([^/]+)\/([^/]+)$/i.exec(input);
    const adoKey = /^dev\.azure\.com\/([^/]+)\/([^/]+)\/([^/]+)$/i.exec(input);
    const invalid = () => ({ error: '仓库地址格式不合法' });
    if (/[\x00-\x1f\x7f-\x9f]/.test(text)) return invalid();
    if (adoHttps || adoSsh || adoKey) {
      if (text.length > 1024 || adoHttps?.[2]?.toLowerCase() === 'vs-ssh'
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
        return { repo: `dev.azure.com/${org}/${parts.join('/')}`.toLowerCase().replace(/ /g, '%20'), url: input };
      } catch {
        return invalid();
      }
    }

    if (/[\s;|&$`<>]/.test(input) || input.startsWith('-')) return invalid();
    const cleanSlug = (v) => String(v || '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '').toLowerCase();
    const isValidSlug = (s) => /^[a-z0-9._-]+\/[a-z0-9._-]+$/i.test(s) && !s.includes('..');
    const isAdoHost = (host) => /^(?:(?:ssh\.)?dev\.azure\.com|[a-z0-9-]+\.visualstudio\.com)$/i.test(host);
    if (isValidSlug(input.replace(/\.git$/i, ''))) {
      const repo = cleanSlug(input);
      return { repo, url: `https://github.com/${repo}.git` };
    }
    const scp = input.match(/^git@([a-z0-9.-]+):([^/]+\/[^/]+?)(?:\.git)?$/i);
    if (scp) {
      const repo = cleanSlug(scp[2]);
      if (!isValidSlug(repo) || isAdoHost(scp[1])) return invalid();
      return { repo: scp[1].toLowerCase() === 'github.com' ? repo : `${scp[1].toLowerCase()}/${repo}`, url: input };
    }
    try {
      const u = new URL(input);
      if (isAdoHost(u.hostname)) return invalid();
      if (u.protocol !== 'https:' && u.protocol !== 'http:' && u.protocol !== 'ssh:') {
        return { error: '仅支持 https://、ssh://、git@ 或 owner/repo' };
      }
      const parts = u.pathname.replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
      if (parts.length !== 2) return { error: '仓库 URL 需包含 owner/repo' };
      const repo = `${parts[0]}/${parts[1]}`.toLowerCase();
      if (!isValidSlug(repo)) return invalid();
      return { repo: u.hostname === 'github.com' ? repo : `${u.hostname}/${repo}`, url: input };
    } catch {
      return { error: '请输入 owner/repo 或合法 Git URL' };
    }
  }

  window.HubGitRepoInput = { normalize };
})();
