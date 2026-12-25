const TEAM_SLASH_RE = /^\s*\/(?:fleet|team)(?:\s+([\s\S]*))?$/i;

const DSH_AGENT_TEAM_DIRECTIVE = [
  '[Agent Teams 模式已开启]',
  '用户已明确要求本轮启用 Agent Teams 并行协作模式。',
  '你作为 Team Lead，应将可独立推进的子任务拆分并通过 `team_task_create` 建表、调用 `spawn_teammate` 创建具备清晰职责和无冲突写范围（disjoint `writeScopes`）的队友并行执行。',
  '在给出最终答复前，务必用 `list_agents` / `team_task_list` 与 `wait_agent` 等待所有必选队友完成并汇总验收结果；若任务本身极简单（如单句问答）无需硬拆，可直接答复。',
].join('\n');

const DSH_SUBAGENT_FALLBACK_DIRECTIVE = [
  '[Agent Team / 并行编排模式已开启]',
  '用户已明确要求本轮采用多代理并行编排。当前 DSH 实例未启用实验性 Agent Teams 插件（`agentTeams`），请优先使用可用的并行子代理工具（如 `subagent` / `subagent_fork`）将独立子任务分发并行执行，并在收尾前统一汇总核验结果。',
].join('\n');

export function stripTeamSlashPrefix(text) {
  const raw = String(text || '');
  const match = raw.match(TEAM_SLASH_RE);
  return match ? String(match[1] || '').trim() : raw;
}

export function resolveDshAgentTeamDirective({
  ctx,
  agent,
  fleetMode = false,
  restricted = false,
  isSuperMasterAsk = false,
  isolatedReport = false,
} = {}) {
  if (fleetMode !== true || restricted || isSuperMasterAsk || isolatedReport) {
    return { active: false, mode: '', directive: '' };
  }
  const agentTeamsSvc = (typeof ctx?.get === 'function' ? ctx.get('agentTeams') : undefined) || ctx?.agentTeams;
  const hasNativeTeam = Boolean(
    agentTeamsSvc
    && (typeof agentTeamsSvc.tryMembership !== 'function' || agentTeamsSvc.tryMembership(agent) !== undefined),
  );
  return hasNativeTeam
    ? { active: true, mode: 'agent_team', directive: DSH_AGENT_TEAM_DIRECTIVE }
    : { active: true, mode: 'subagent_fallback', directive: DSH_SUBAGENT_FALLBACK_DIRECTIVE };
}
