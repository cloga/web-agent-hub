import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const BUILTIN_MCP_NAMES = ['github-mcp-server', 'githubiq'];

export function resolveAskMcpScope(ctx, configDir, disabledMcpServers = []) {
  const required = ctx.disableMcp ? '' : String(ctx.requiredMcp || '').trim().toLowerCase();
  const disabledList = Array.isArray(disabledMcpServers) ? disabledMcpServers : [];
  let mcpServers = {};
  let name = '';
  let isBuiltin = false;
  if (required) {
    const isExplicitlyDisabled = disabledList.some((value) => String(value || '').trim().toLowerCase() === required);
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
