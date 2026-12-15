import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { withAbortSignal } from '../../shared/abortable.mjs';
import { GITHUB_MCP_READ_TOOLS } from '../../shared/policy.mjs';

export const BUILTIN_GITHUB_MCP = 'github-mcp-server';
export const BUILTIN_MCP_NAMES = [BUILTIN_GITHUB_MCP, 'githubiq'];
const REQUIRED_GITHUB_READ_TOOLS = [
  'list_pull_requests', 'pull_request_read', 'list_issues', 'issue_read', 'actions_list', 'actions_get',
];
export const isBuiltinGitHubMcpName = (name) => name === BUILTIN_GITHUB_MCP || name === 'github';

export function resolveAskMcpScope(ctx, configDir, disabledMcpServers = []) {
  const required = ctx.disableMcp ? '' : String(ctx.requiredMcp || '').trim().toLowerCase();
  const disabledList = Array.isArray(disabledMcpServers) ? disabledMcpServers : [];
  let mcpServers = {};
  let name = '';
  let isBuiltin = false;
  if (required) {
    const isExplicitlyDisabled = disabledList.some((value) => {
      const id = String(value || '').trim().toLowerCase();
      return id === required || (required === BUILTIN_GITHUB_MCP && isBuiltinGitHubMcpName(id));
    });
    if (BUILTIN_MCP_NAMES.includes(required)) {
      if (isExplicitlyDisabled) {
        throw new Error(`Required built-in MCP "${required}" is disabled in the local Copilot settings.`);
      }
      name = required;
      isBuiltin = true;
    } else {
      const configPath = path.join(configDir, 'mcp-config.json');
      let config;
      try {
        config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      } catch (error) {
        throw new Error(`Required MCP "${required}" cannot be loaded from the local Copilot MCP config.`, { cause: error });
      }
      const matches = Object.entries(config?.mcpServers || {}).filter(([id]) => id.toLowerCase() === required);
      const [id, server] = matches[0] || [];
      if (matches.length !== 1 || !server || typeof server !== 'object' || server.disabled === true
        || isExplicitlyDisabled) {
        throw new Error(`Required MCP "${required}" must identify one enabled server in the local Copilot MCP config.`);
      }
      name = id;
      mcpServers = { [name]: server };
    }
  }
  return {
    name,
    isBuiltin,
    mcpServers,
    disabledMcpServers: BUILTIN_MCP_NAMES.filter((id) => id !== required),
    key: createHash('sha256').update(JSON.stringify({ name, isBuiltin, mcpServers })).digest('hex'),
  };
}

export async function verifyBuiltinGitHubMcp(mcp, { signal, timeoutMs }) {
  const unsupported = () => new Error('Built-in GitHub MCP verification is unsupported by this Copilot runtime.');
  if (typeof mcp?.listConfigured !== 'function' || typeof mcp?.listTools !== 'function') throw unsupported();

  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new Error('Scoped GitHub MCP verification timed out.')), timeoutMs);
  const verificationSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  const run = (operation) => withAbortSignal(operation, verificationSignal);
  const checkRpcError = (error) => {
    verificationSignal.throwIfAborted();
    if (error?.code === -32601 || /\bmethod not found\b/i.test(error?.message || '')) throw unsupported();
  };
  const inspect = async () => {
    let inventory;
    try {
      inventory = await run(() => mcp.listConfigured());
    } catch (error) {
      checkRpcError(error);
      throw new Error('Built-in GitHub MCP inventory could not be verified in this session.');
    }
    const servers = inventory?.servers;
    if (!Array.isArray(servers) || servers.some((server) => typeof server?.name !== 'string'
      || typeof server?.enabled !== 'boolean')) {
      throw unsupported();
    }
    if (servers.some(({ name, enabled }) => enabled && !isBuiltinGitHubMcpName(name))) {
      throw new Error('Copilot reported an enabled MCP server outside the requested scope.');
    }
    const targets = servers.filter(({ name }) => isBuiltinGitHubMcpName(name));
    if (targets.length === 0) throw new Error('Built-in GitHub MCP was not discovered in this session.');
    if (targets.length !== 1 || targets[0].source !== 'builtin') {
      throw new Error('GitHub MCP built-in provenance could not be verified in this session.');
    }
    const { name, enabled, live } = targets[0];
    if (!enabled || live?.status === 'disabled') {
      throw new Error('Built-in GitHub MCP is disabled or blocked by policy in this session.');
    }
    if (live?.status === 'needs-auth') throw new Error('Built-in GitHub MCP requires authentication in this session.');
    if (live?.status === 'stopped') throw new Error('Built-in GitHub MCP is stopped or blocked by policy in this session.');
    if (live?.status === 'failed') throw new Error('Built-in GitHub MCP failed to connect in this session.');
    if (!['connected', 'pending', 'not_configured'].includes(live?.status)) {
      throw new Error('Built-in GitHub MCP lifecycle could not be verified in this session.');
    }
    return { name, status: live.status };
  };

  try {
    let { name, status } = await inspect();
    if (status === 'not_configured') {
      if (typeof mcp.startServer !== 'function') throw unsupported();
      try {
        await run(() => mcp.startServer({ serverName: name }));
      } catch (error) {
        checkRpcError(error);
        await inspect();
        throw new Error('Built-in GitHub MCP could not be initialized in this session.');
      }
      ({ name, status } = await inspect());
    }
    while (status === 'pending') {
      await run(() => delay(200, undefined, { signal: verificationSignal }));
      ({ name, status } = await inspect());
    }
    if (status !== 'connected') throw new Error('Built-in GitHub MCP could not be initialized in this session.');
    let result;
    try {
      result = await run(() => mcp.listTools({ serverName: name }));
    } catch (error) {
      checkRpcError(error);
      throw new Error('Built-in GitHub MCP read-only tools could not be verified in this session.');
    }
    const tools = result?.tools;
    const isVerifiedReadTool = (tool) => GITHUB_MCP_READ_TOOLS.includes(tool?.name);
    if (!Array.isArray(tools) || !tools.some(isVerifiedReadTool)) {
      throw new Error('Built-in GitHub MCP exposes no verified read-only tools in this session.');
    }
    if (!tools.every(isVerifiedReadTool)) {
      throw new Error('Built-in GitHub MCP exposes tools outside the verified read-only catalog in this session.');
    }
    const names = new Set(tools.map(({ name }) => name));
    const missing = REQUIRED_GITHUB_READ_TOOLS.filter((name) => !names.has(name));
    if (missing.length) {
      throw new Error(`Built-in GitHub MCP is missing required read-only tools in this session: ${missing.join(', ')}.`);
    }
  } finally {
    clearTimeout(timer);
  }
}
