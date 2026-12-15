# 双语侧栏：保留一个入口，把分组读清楚

- verified_at: 2026-12-15
- recheck_trigger: 增删或改名顶级分组、改变排序或折叠语义、调整抽屉宽度或引入图标栏时复核。
- related_assets: [侧栏操作基线](2026-12-11-sidebar-actions.md) · [紧凑布局基线](2026-12-11-compact-sidebar.md) · [侧栏渲染](../../web/app.js) · [样式](../../web/styles.css) · [移动端校验](../../scripts/verify-web-mobile.mjs)

## 三个已核实的参照

| 官方资料 | 可以核实的行为 | 本项目取舍 |
| --- | --- | --- |
| [Primer NavList](https://primer.style/product/components/nav-list/)（[组件源码](https://raw.githubusercontent.com/primer/react/main/packages/react/src/NavList/NavList.tsx)） | 分组可具名；条目前置视觉、尾部操作各有其位。含子导航的条目以 `aria-expanded` 表达展开状态。 | 四个分组头均用左侧箭头提示折叠，计数和创建操作留在文字之后；切换语言不增加导航按钮。 |
| [VS Code · Primary Side Bar](https://code.visualstudio.com/docs/configure/custom-layout#_primary-side-bar) | Activity Bar 图标切换视图，Primary Side Bar 承载 Explorer、Search 等视图内容。 | 区分「打开入口」与「浏览组内内容」：Super Master 是直达入口，不伪装成折叠分组。 |
| [Linear · Favorites](https://linear.app/docs/favorites.md) | 收藏是通往原对象的个人快捷方式；首次收藏后，Favorites 分区出现在 Your Teams 上方。 | 收藏区和机器树保留各自入口；从收藏打开同一会话，不复制或移动会话。 |

## Adopted · 可执行验收

两份 12 月 11 日记录已解决图标错位与深层标题被挤压的问题。本次缺口是四个同级组混用英文和中英混排，而不是层级不够。双语命名是本项目的决定，不是三家产品的规范。

1. 在有收藏权限的非嵌入视图，用默认排序检查 Super Master 之后的四组：Favorites／收藏、Machines／机器、Group Chat／群聊、Game Room／游戏房。每组只有一个折叠按钮。自定义排序、展开一组并选中会话，切换中英文后核对顺序、展开状态和当前会话均未变；刷新后仍使用刚选的语言。
2. 用键盘逐组展开、收起：`aria-expanded` 与内容可见性一致，重绘后焦点仍在触发按钮。独立点击创建、导航和折叠控件，检查没有连带操作；Super Master 仍直接打开或创建会话。
3. 仅比较四个分组头：分别测量各行箭头、图标、文字的横向起点，每列最大差值 ≤2px；Super Master 不参与同轴断言。带计数、长译名或创建按钮时，文字与尾部控件不得重叠。
4. 选中同时出现在收藏和机器树里的会话，断言当前项的 2.5px 左侧标记全栏唯一；展开组或后台任务活跃不产生第二条标记。用活跃及空闲历史会话作对照：活跃点为 6px，空闲历史行不显示空心圈。
5. 运行 `npm run test:web`，用同一长列表检查桌面 260/280/288px 栏宽及 360/390px 手机视口。五层会话标题在 260px 栏宽至少 90px，其余至少 110px；悬停及键盘聚焦不吞标题宽度，抽屉无横向溢出。触屏下测量分组按钮和独立操作的实际命中区（非 SVG 尺寸）：行高至少 36px，图标按钮至少 36×36px。

## Rejected / Deferred · 不采用的做法

- **不照搬 VS Code 双栏 Activity Bar**：额外图标轨道会占用 260px 栏宽，又把读分组名变成先猜图标再切视图。
- **不照搬 Linear 的空收藏隐藏规则**：Hub 现有空态告诉用户如何添加收藏；改标签不应改变空态、权限或离线行为。
- **不引入 Primer React，也不翻译用户内容**：原生按钮与现有 DOM 已能表达两类入口。应用生成的树节点标签、操作及提示随语言切换；用户命名的会话和工作区保留原文，以便按原名查找。
