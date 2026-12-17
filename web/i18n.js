// Sidebar chrome only. Translate semantic keys, never names, paths, or chat content.
(() => {
  'use strict';
  const storageKey = 'hub_sidebar_language_v1';
  const copy = {
    favorites: ['收藏', 'Favorites'], machines: ['机器', 'Machines'],
    rooms: ['群聊', 'Group Chat'], games: ['游戏房', 'Game Room'],
    undercover: ['谁是卧底', "Who's the Spy"], werewolf: ['狼人杀', 'Werewolf'], sandbox_rpg: ['角色扮演沙盒', 'RPG Sandbox'],
    now: ['刚刚', 'just now'], minutes: ['{0}分钟', '{0}m'], hours: ['{0}小时', '{0}h'], days: ['{0}天', '{0}d'], months: ['{0}个月', '{0}mo'],
    history: ['历史对话', 'Chat history'], settings: ['设置', 'Settings'], logout: ['退出登录', 'Sign out'],
    toolTelemetry: ['工具遥测', 'Tool telemetry'],
    switchLanguage: ['切换到英语', 'Switch to Chinese'], closeSidebar: ['关闭侧边栏', 'Close sidebar'],
    toggleSidebar: ['切换侧边栏', 'Toggle sidebar'], resize: ['调整侧边栏宽度', 'Resize sidebar'],
    dragResize: ['拖动调整宽度（双击恢复默认）', 'Drag to resize; double-click to reset'],
    theme: ['主题', 'Theme'], business: ['商务', 'Business'], tech: ['极客', 'Tech'], playful: ['童趣', 'Playful'],
    repoChat: ['新建当前仓库对话', 'New repository chat'], workbench: ['AI 工作台', 'AI Workspace'], family: ['家庭 AI 助手', 'Family AI Assistant'],
    owner: ['管理员', 'Owner'], member: ['家庭成员', 'Family member'], kid: ['学习模式', 'Learning mode'],
    expand: ['展开{0}', 'Expand {0}'], collapse: ['收起{0}', 'Collapse {0}'],
    expandAll: ['全部展开', 'Expand all'], collapseAll: ['全部收起', 'Collapse all'],
    reorder: ['调整排序', 'Reorder'], doneReordering: ['完成排序', 'Finish reordering'],
    star: ['{0}：收藏', 'Favorite: {0}'], saveFavorite: ['添加收藏', 'Add to favorites'], removeFavorite: ['取消收藏', 'Remove from favorites'],
    offlineFavorites: ['网络离线，收藏保留，恢复连接后可用。', 'Your favorites are saved. Reconnect to use them.'],
    emptyFavorites: ['点击会话旁的星标添加收藏。', 'Star a chat to add it to your favorites.'], loadingFavorites: ['正在读取收藏…', 'Loading favorites…'],
    unavailableFavorites: ['暂时无法读取收藏。', 'Favorites are temporarily unavailable.'],
    favoriteSaveError: ['收藏未保存。', 'Could not save your favorites.'], favoriteOpenError: ['无法打开收藏。', 'Could not open this favorite.'],
    favoriteLimit: ['收藏已满，请先移除一项或清理不可用收藏。', 'Favorites are full. Remove one or clear unavailable favorites.'],
    notInTree: ['原会话暂未出现在机器树中。', 'This chat is not in the machine list yet.'],
    clearFavorites: ['清理不可用收藏', 'Clear unavailable favorites'],
    confirmClear: ['移除所有当前不可用的收藏（包括暂未同步的会话）？这不会删除原会话。', 'Remove all unavailable favorites, including chats not yet synced? This will not delete the chats.'],
    details: ['{0}：路径与收藏操作', 'Path and favorite actions for {0}'], locate: ['定位原会话', 'Locate original chat'],
    up: ['上移', 'Move up'], down: ['下移', 'Move down'], fewerFavorites: ['收起更多收藏', 'Show fewer favorites'],
    moreFavorites: ['展开其余 {0} 个收藏', 'Show more favorites ({0})'], fewerChats: ['收起部分会话', 'Show fewer chats'], moreChats: ['展开其余 {0} 条', 'Show more chats ({0})'],
    noAgents: ['暂无可用节点', 'No agents available'], noRepo: ['暂无匹配仓库的在线节点', 'No online agents match this repository'],
    no_online_hosts: ['当前没有在线宿主机，请先启动本地节点。', 'No machines are online. Start a local agent.'],
    no_healthy_hosts: ['匹配仓库的在线宿主机当前不可执行，请恢复节点后重试。', 'Matching agents are unavailable. Restore an agent and try again.'],
    no_matching_workspace: ['在线宿主机尚未同步仓库 {0} 的工作区。', 'No online machine has synced a workspace for {0}.'],
    openMaster: ['打开{0}（后台任务不中断）', 'Open {0} without interrupting background tasks'],
    expandMatches: ['展开{0}局次', 'Expand matches for {0}'], collapseMatches: ['收起{0}局次', 'Collapse matches for {0}'],
    openLobby: ['打开「{0}」大厅', 'Open the {0} lobby'], live: ['{0}局', '{0} live'],
    matchCount: ['{0} 局进行中，共 {1} 局', '{0} live / {1} total'], newMatch: ['开一局新「{0}」', 'Start a new {0} match'],
    match: ['对局', 'Match'], director: ['导演', 'Director'], play: ['我来玩', 'Play'], watch: ['观战', 'Spectate'],
    wolvesWin: ['狼人胜', 'Werewolves won'], villagersWin: ['好人胜', 'Villagers won'], spyWin: ['卧底胜', 'Spy won'], civiliansWin: ['平民胜', 'Civilians won'],
    round: ['第{0}轮', 'Round {0}'], deleteMatch: ['删除该对局', 'Delete match'], finished: ['已结束', 'Finished'],
    newRoom: ['新建群聊', 'Create group chat'], emptyRooms: ['点 + 新建多助手群聊', 'Use + to create a group chat'],
    leadOffline: ['{0}离线', '{0} offline'], leadOfflineName: ['{0}离线 ({1})', '{0} offline ({1})'],
    brandingSettings: ['品牌与角色命名', 'Branding & role labels'],
    brandingHint: ['对所有成员生效，不更改权限或会话。副标题留空则隐藏。', 'Applies to all members without changing permissions or sessions. Leave the subtitle blank to hide it.'],
    brandingNameEn: ['品牌名 · EN', 'Brand name · EN'], brandingNameZh: ['品牌名 · 中文', 'Brand name · 中文'],
    brandingSubtitle: ['副标题（可选）', 'Subtitle (optional)'],
    brandingRole_chief: ['总助手', 'Top-level assistant'], brandingRole_lead: ['群组协调', 'Group coordinator'],
    brandingRole_builder: ['任务执行', 'Task execution'], brandingRole_reviewer: ['任务审校', 'Task review'],
    brandingChiefSettings: ['{0}配置', '{0} settings'],
    brandingPreview: ['预览', 'Preview'], brandingSave: ['保存', 'Save'], brandingReset: ['恢复默认', 'Reset to defaults'],
    brandingSaving: ['正在保存…', 'Saving…'], brandingSaved: ['已保存。', 'Saved.'],
    brandingResetDone: ['已恢复默认。', 'Defaults restored.'], brandingSaveFailed: ['未能保存。', 'Could not save.'],
    online: ['在线', 'Online'], offline: ['离线', 'Offline'], participantsOnline: ['{0}/{1} 在线', '{0}/{1} online'],
    hostOnline: ['{0}/{1} 个节点在线', '{0}/{1} agents online'],
    moreActions: ['{0}：更多操作', 'More actions for {0}'], viewUpdates: ['查看升级', 'View update'], update: ['有更新', 'Update available'],
    settingsUpdates: ['设置与管理（{0} 个节点可更新）', 'Settings and management (agent updates: {0})'],
    oneGame: ['1局', '1 game'], totalGames: ['{0}局', '{0} games'],
    viewAgentUpdates: ['查看 {0} 个可更新节点', 'View agent updates ({0})'], updates: ['{0} 个可更新', 'Updates: {0}'],
    dragAgent: ['拖动调整节点顺序', 'Drag to reorder agents'], dragMachine: ['拖动调整机器顺序', 'Drag to reorder machines'], drag: ['拖动调整顺序', 'Drag to reorder'],
    machine: ['机器：{0}', 'Machine: {0}'], unknownMachine: ['未知机器', 'Unknown machine'], unknownAgent: ['未知节点', 'Unknown agent'],
    ungrouped: ['未分组', 'Ungrouped'], workspace: ['工作区', 'Workspace'], untitled: ['未命名', 'Untitled'], newChat: ['新对话', 'New chat'],
    newChatIn: ['在「{0}」新建对话', 'New chat in {0}'], webChats: ['网页对话', 'Web chats'], noChats: ['暂无会话，点击 + 开始', 'No chats yet. Use + to start one.'],
    syncOffline: ['节点离线，上线后自动同步工作区', 'Agent offline. Workspaces will sync on reconnect.'],
    noMachines: ['暂无在线宿主机', 'No machines online'], disconnected: ['未连接 ({0})', 'Disconnected ({0})'],
    rename: ['重命名「{0}」', 'Rename {0}'], deleteChat: ['删除此网页对话', 'Delete web chat'], deleteNamed: ['删除 {0}', 'Delete {0}'],
    confirmDelete: ['确认删除网页对话「{0}」？\n仅删除云端网页记录，不影响桌面端历史。', 'Delete the web chat “{0}”?\nOnly the cloud record will be deleted. Your desktop history will be kept.'],
    deleteFailed: ['删除失败：{0}', 'Could not delete the chat: {0}'],
    approval: ['待确认审批', 'Approval needed'], question: ['待回答问题', 'Answer needed'], error: ['执行出错，需关注', 'Execution failed'],
    attention: ['需要关注', 'Needs attention'], running: ['运行中', 'Running'], runningCount: ['运行 {0}', 'Running: {0}'], unread: ['有新消息', 'Unread'], idle: ['空闲', 'Idle'],
  };
  const supported = value => value === 'zh-CN' || value === 'en';
  let language;
  try { language = localStorage.getItem(storageKey); } catch { /* Private or sandboxed storage. */ }
  if (!supported(language)) language = /^zh/i.test(navigator.language) ? 'zh-CN' : 'en';
  document.documentElement.lang = language;
  const t = (key, ...args) => copy[key][language === 'en' ? 1 : 0].replace(/\{(\d+)\}/g, (_, i) => String(args[i] ?? ''));
  window.SidebarI18n = Object.freeze({
    t, getLanguage: () => language,
    setLanguage(value) {
      if (!supported(value)) return;
      language = value;
      document.documentElement.lang = value;
      try { localStorage.setItem(storageKey, value); } catch { /* Keep in-memory selection. */ }
    },
  });
})();
