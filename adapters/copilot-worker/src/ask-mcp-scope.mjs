import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const BUILTIN_MCP_NAMES = ['github-mcp-server', 'githubiq'];

export function resolveAskMcpScope(ctx, configDir, disabledMcpServers) {
  const required = ctx.disableMcp ? '' : String(ctx.requiredMcp || '').trim().toLowerCase();
  let mcpServers = {};
  let name = '';
  if (required) {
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
      || disabledMcpServers.some((value) => value.toLowerCase() === required)) {
      throw new Error(`Required MCP "${required}" must identify one enabled server in the local Copilot MCP config.`);
    }
    name = id;
    mcpServers = { [name]: server };
  }
  return {
    name,
    mcpServers,
    disabledMcpServers: BUILTIN_MCP_NAMES.filter((id) => id !== required),
    key: createHash('sha256').update(JSON.stringify(mcpServers)).digest('hex'),
  };
}
