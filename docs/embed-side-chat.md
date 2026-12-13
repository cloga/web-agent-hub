# Side Chat 接入指南（统一主站引擎）

Side Chat 将 Web Agent Hub 的**完整聊天引擎**以右侧抽屉形式嵌入到自有项目网站中。`/embed` 和 `/embed.html` 均重写到主站 `index.html`，由 `body.embed-mode` 收紧导航范围；不再维护独立聊天前端，既有宿主集成无需修改。

- **仅限 Owner 使用**：`GET /api/embed/config` 严格校验 Hub Owner 身份（未登录返回 `401`，非 Owner 返回 `403`）。
- **严格 Repo 工作区绑定**：服务端根据 `HUB_EMBED_SITES_JSON` 中的 `repo` 字段，仅返回在线且本地工作区精确匹配该仓库的宿主机；无匹配时明确提示原因，绝不回退到其他目录。
- **与主 Portal 完全互通**：复用 Session / Turn / Approval / Web PubSub API、流式 Markdown、主题、模型与执行模式、文件/文件夹上传、引用、提问卡、草稿和排队；默认收起的侧栏仅展示绑定仓库在线节点、单聊及明确绑定相同 `projectRepo` / `repoSpec` 的项目群，并沿用成员 ACL。未绑定仓库的群不因宿主相同而纳入。
- **零元素点选、零依赖**：不抓取整页 DOM，仅通过 `postMessage` 传递轻量页面上下文，发送前以可见、可一键移除的小标签展示，并明确标注为不可信参考材料。
- **正文与执行上下文分离**：上下文芯片可取消勾选，SPA 换页不会自动重新开启。发送/排队时快照以独立 `pageContext` 字段提交；服务端最多保留 16 个原始类型字段（键 40、字符串值 400 字符），仅注入本轮执行器提示词，聊天记录 `message.content` 保持用户正文，元数据最多保存精简路径/标题摘要。
- **单顶栏**：宿主关闭条仅在 iframe 加载/失败时显示；收到 `wah:ready` 后由主站紧凑顶栏接管。支持新窗口打开当前会话、关闭、Esc 与移动遮罩。未登录时在抽屉内提供新窗口登录入口，登录后点击「重新连接」。

---

## 一、Hub 服务端配置

### 1. 配置环境变量 `HUB_EMBED_SITES_JSON`

在 Azure Static Web Apps 的应用设置（Application Settings）中新增 `HUB_EMBED_SITES_JSON`：

```json
{
  "example-portal": {
    "allowedOrigins": ["https://app.example.test", "https://portal.example.test"],
    "repo": "example-org/portal",
    "defaultHostId": "dev-copilot-01",
    "title": "Example Portal"
  }
}
```

字段说明：
- `allowedOrigins`（必填）：允许通过 `postMessage` 通信的宿主站点 Origin 白名单（仅接受 `https://` 或 `http://`，拒绝 `*`）。
- `repo`（必填）：绑定的 Git 仓库（`owner/repo`）。
- `defaultHostId`（可选）：优先选中的默认宿主机 ID。
- `title`（可选）：侧栏顶部显示的站点标题。

### 2. 部署时配置路由级 `frame-ancestors`

主 Portal 保持全局 `frame-ancestors 'none'` 与 `X-Frame-Options: DENY` 不变，仅对 `/embed` 和 `/embed.html` 路由放行指定自有域名：

```json
{
  "route": "/embed.html",
  "rewrite": "/index.html",
  "headers": {
    "Content-Security-Policy": "...; frame-ancestors 'self' https://app.example.test https://portal.example.test",
    "X-Frame-Options": "",
    "Cache-Control": "no-cache"
  }
}
```

将相同的 HTTPS Origin 配入部署变量 `HUB_DEPLOY_FRAME_ANCESTORS_JSON` 与对应站点的 `HUB_EMBED_SITES_JSON.allowedOrigins`。部署生成器仅修改 `/embed` 与 `/embed.html` 的 `frame-ancestors`；不要提交生成后的实例配置。参见[部署契约](deployment.md#private-deploy-repository-contract)。

---

## 二、目标站点 3 步接入

### 第 1 步：宿主站点 CSP 放行（1 行）

在目标站点的 `Content-Security-Policy` 响应头中，为 Hub 域名放行 `script-src` 与 `frame-src`：

```text
script-src 'self' https://hub.example.test; frame-src 'self' https://hub.example.test;
```

### 第 2 步：Owner 登录后加载并初始化（5 行）

仅在确认当前用户为 Owner 后动态挂载 `embed.js`（普通访客完全不加载）：

```html
<script src="https://hub.example.test/embed.js" defer></script>
<script>
  const sideChat = window.WebAgentHubEmbed.init({
    hubUrl: 'https://hub.example.test',
    siteId: 'example-portal',
    getContext: () => ({ path: location.pathname, title: document.title }),
    width: 420,
    fabBottom: '20px',
    mobileFabBottom: 'calc(68px + 20px + env(safe-area-inset-bottom, 0px))',
  });
</script>
```

### 第 3 步：SPA 路由切换与登出清理

```js
// 路由切换时更新轻量上下文（不会抓取整页）
router.afterEach((to) => {
  sideChat.setContext({ path: to.fullPath, title: document.title });
});

// 登出时销毁悬浮入口与抽屉
onLogout(() => sideChat.destroy());
```

`init()` 返回控制器：`{ open, close, toggle, setContext, destroy }`。移动端（`<= 768px`）打开时自动切换为全屏面板并保留清晰关闭按钮。

### 悬浮按钮底部避让（可选）

- `fabBottom`：桌面端底部距离，默认 `'20px'`。
- `mobileFabBottom`：移动端（`<= 768px`）底部距离；省略时继承已校验的 `fabBottom`。初始化即生效，窗口缩放或横竖屏切换时自动更新。
- 仅接受字符串形式的 CSS 长度（`px`、`rem`、`em`、`vh`、`dvh`、`svh`、`lvh`、`vw`、`dvw`、`vmin`、`vmax`，或无单位 `0`）、`calc(...)` 和 `env(safe-area-inset-bottom, 0px)`（fallback 可省略或使用上述长度）。表达式必须同时通过白名单与浏览器 CSS 语法校验；分号、换行、注释、`url()`、`var()`、`expression()` 等不受支持，非法值安全回退 `'20px'`。

上例为 `68px` 的移动端底栏预留高度、`20px` 间距与安全区；无需底栏避让的既有调用方不传参数即可保持原有位置。宿主站点若已将安全区计入底栏高度，应相应调整表达式，避免重复计入。
