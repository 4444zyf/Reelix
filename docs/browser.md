# 平台浏览器与双模式交互接管（Browser & Handoff）：设计文档

日期：2026-12-23
状态：设计已定稿（待实施），已按 Astra 6.3 架构与安全审查第 1 轮（32 项）及第 2 轮复核（13 项）全部收敛

相关文档：[plugins.md](plugins.md)、[plugin-guide.md](plugin-guide.md)、[plugin-reference.md](plugin-reference.md)、[models.md](models.md)、[sites.md](sites.md)、[scene-finder.md](scene-finder.md)、[settings.md](settings.md)、[deployment.md](deployment.md)。

审查记录：[Design review: Platform Browser & Handoff (Astra 6.3)](t3-thread://v2/a05148ac-3b0f-4782-8c7e-c055a9e62d77/thread:delegated-task:command%3Amcp%3A20bcbd05-6b06-40fa-9c85-5604f0c27294%3Adelegate-task%3Abrowser-design-review1-astra)、[Design re-review #2: Platform Browser & Handoff (Astra 6.3)](t3-thread://v2/a05148ac-3b0f-4782-8c7e-c055a9e62d77/thread:delegated-task:command%3Amcp%3A020a5d21-b1e5-4c51-8612-c61879ae6cab%3Adelegate-task%3Abrowser-design-review2-astra)（见 §10）。

---

## 1. 设计决策总览（Agreed Decisions）

以下 9 项核心决策已于 2026-12-23 需求访谈确认，并经 Astra 6.3 验证与现有架构完全兼容，作为本设计与后续分阶段实施的单一事实来源：

| # | 维度 | 已确认决策 | 关键工程约束 |
| --- | --- | --- | --- |
| 1 | 架构定位 | **分层平台能力（Hybrid）** | 平台原生承载会话管理、实时流与人工接管（Handoff）编排；底层引擎（本地 Chromium / 外部 CDP）可配置，并通过权威解析器与 `reelix:browser@1` seam 保持扩展性 |
| 2 | 回调与双模式契约 | **声明式能力契约** | 每次交互请求声明支持的模式（`builtin` 和/或 `external`，至少其一）及各自回调方式；双模式流程给用户二选一，强依赖服务端 profile 的流程默认仅开放 `builtin`（若声明了外部粘贴 Cookie/验证码等回调则同样开放双模式；绝不把无校验的 `confirm` 当作服务端已登录证明） |
| 3 | 前端呈现与推荐策略 | **就地大尺寸内嵌模态框 + 智能高亮推荐 + 保留 `/browser`** | 非 `localhost` 远程访问默认高亮「用 Reelix 内置浏览器」，本机 `localhost` 默认高亮「用本机浏览器」，随时一键切换；点击内置浏览器就地弹出 `<BrowserHandoffModal>`（支持全屏 / 在 `/browser` 打开），完成后自动关闭；独立 `/browser` 页继续用于标签页总览与观看 Agent 操作 |
| 4 | 传输与渲染 | **单连接 WebSocket 二进制帧 + `<canvas>` + 共享 CDP 背压 + 自动降级 SSE+POST** | 下行二进制 JPEG/PNG 帧（CDP 原生支持格式，见 §6.1）+ 轻量 JSON 元数据，上行节流交互；`<canvas>` + `createImageBitmap` 绘制（零 Base64、零每帧 React 重渲染）；每 Tab 单 CDP 会话，CDP `screencastFrameAck` 与观看者信用窗口解耦，加首帧补发；反代屏蔽 WS 时自动回退 SSE + 有序 POST |
| 5 | 进程、Profile 与代理模型 | **单共享 Chromium 进程 + 隔离 `BrowserContext`** | 使用 `storageState({ indexedDB: true })` 原子持久化（`0o600`）+ 版本化离线迁移事务（见 §5.3）；按 Context 独立 `proxy`（OAuth 显式绕过 loopback）；可续期有界租约（兼容 `sites` 30 分钟等待）+ `max_contexts` 原子容量预留与 LRU 淘汰 |
| 6 | 模型 OAuth 隐私隔离 | **默认临时无痕 Context（`ephemeral: true`）** | 授权完成、取消或超时即销毁 Context 与所有 Cookie，使用经运行时校验的内存级 tmpfs 临时目录、禁下载/禁崩溃转储/禁录制（非 tmpfs 宿主默认降级为仅外部授权，需主人显式开启开关）；与 Agent、所有插件及常规 `/tabs` 列表完全隔离（需独立 `viewGrant` 访问） |
| 7 | 交互体验与视口策略 | **补齐桌面/弹窗/粘贴/IME 交互 + 独占自适应视口** | 支持前进/后退/刷新/关页/新页、`window.open` 弹窗树自动跟随与关闭回切、悬停/拖拽/右键/双击、合并滚轮、`Ctrl/Cmd+A/C/V/X/Z`（macOS `Meta`→Linux `Control`）、工具栏粘贴（非 HTTPS/iOS 回退弹窗）、中文 IME 合成输入；独占会话按设备自适应（切换桌面/移动版同时联动 CDP 触摸仿真，无需重建 Context）；Agent 共享页锁定 `1280×860` |
| 8 | 首批接入范围 | **核心全打通 + 示范插件接入** | 覆盖平台浏览器核心、模型服务商 OAuth 双模式（`model-login.ts` / `Providers.tsx`）、`/browser`、Chat `VerificationCard`、Inbox 接管项、插件 SDK（`prepareCallback` / `handoffStart` / `handoffWait` / `handoff`），并接入 `plugins/examples/scene-browser-search` 与 `plugins/sites`（保持 `sites` 固定步骤、TOTP、文本验证码与 Agent 接管 100% 兼容） |
| 9 | 默认引擎归属与 `plugins/browser` 瘦身 | **平台内置默认引擎 + `plugins/browser` 仅控制 Agent 工具开关** | 默认 Chromium/CDP 引擎移入 `packages/server/src/browser/`（由 `OWNER_SETTINGS` 保护的 `config.browser` 配置，并在解析默认值的原始 YAML 阶段兼容迁移旧 `plugins.browser.*` 及 core `REELIX_CHROMIUM`），在 `pluginManager.start()` 之前注册完整平台 `ProviderOwner`；`plugins/browser` 瘦身为仅通过服务端内部受限 `AgentBrowserCapability` 注册 14 个 `browser_*` 工具，去盲等并补全 `AbortSignal` |

---

## 2. 现状诊断与核心痛点（Codebase Audit）

基于当前仓库源码与运行环境（[Dockerfile](../Dockerfile)：单 `node:22-bookworm-slim` 容器、单 Node 进程监听 `7878` 端口、内置 `/usr/bin/chromium` 与 `fonts-noto-cjk`；以及 [isolation.ts:5-24](../packages/server/src/isolation.ts#L5-L24)：仅在容器设置 `REELIX_AGENT_ID` / `REELIX_PLUGIN_ID` 时启用 OS 多用户隔离），现状存在以下瓶颈：

### 2.1 架构断层：半插件、半硬编码
- 浏览器目前实现为内置 `in-process` 插件 [plugins/browser/package.json](../plugins/browser/package.json)，通过 `reelix:browser@1`（[seams.ts:261-271](../packages/core/src/seams.ts#L261-L271)）向 `sites` / `scene-browser-search` 提供无头 `open / act / close / removeProfile`，通过 `ctx.pi` 注册 14 个工具（[plugins/browser/src/tools.ts](../plugins/browser/src/tools.ts)），并通过 `/api/plugins/browser/*` 暴露实时流与输入路由（[plugins/browser/src/index.ts:67-118](../plugins/browser/src/index.ts#L67-L118)）。
- Web 核心在 [api.ts:249-251](../packages/web/src/lib/api.ts#L249-L251) 与 [BrowserScreen.tsx:32](../packages/web/src/screens/BrowserScreen.tsx#L32) 中硬编码了 `/api/plugins/browser/*` API 路径；[ImageCard.tsx:57](../packages/web/src/components/cards/ImageCard.tsx#L57) 则硬编码导航链接 `/browser?thread=...`。一旦在 `Settings → Plugins` 关闭 `browser` 插件，Agent、主人 `/browser` 页及依赖 `reelix:browser@1` 的插件全部中断。
- 模型服务商登录（[model-login.ts](../packages/server/src/model-login.ts)、[model-proxy.ts](../packages/server/src/model-proxy.ts)、[model-worker.ts](../packages/server/src/model-worker.ts)）与前端 [Providers.tsx:315-373](../packages/web/src/components/settings/Providers.tsx#L315-L373) **已支持** `auth_url` 外链、`device_code`、`info` 提示、`select` 选择与 `manual_code` 手动输入；真正的缺口在于**缺少内置浏览器接管、无法在远程 NAS 部署下直接命中 `pi-ai` 的 `127.0.0.1` loopback 回调，且无法复用为该 provider 配置的代理**（`modelProxy(app.config, provider)`）。
- 插件侧 [context.ts:103-107](../packages/server/src/plugins/context.ts#L103-L107) 与 [context.ts:609-654](../packages/server/src/plugins/context.ts#L609-L654) 只提供程序化动作，没有「请主人用内置或本机浏览器完成登录/验证并把结果交回」的统一抽象。

### 2.2 实时流与交互性能瓶颈
- **SSE + JSON Base64 帧开销**：[plugins/browser/src/index.ts:74-105](../plugins/browser/src/index.ts#L74-L105) 将每帧 JPEG 做 Base64 编码包进 JSON，[BrowserScreen.tsx:31-40](../packages/web/src/screens/BrowserScreen.tsx#L31-L40) 每帧 `setFrame` 触发整组件重渲染并替换 `<img src="data:image/jpeg;base64,...">`。
- **无背压 & 重复 CDP 会话**：每个观看者都新建一个 `CDPSession` 并开启 `Page.startScreencast`；收到帧立刻 `Page.screencastFrameAck`（[index.ts:82-86](../plugins/browser/src/index.ts#L82-L86)），慢客户端无法受控限速，且静态页面无变化时容易卡在 `waitingFrame`。
- **逐事件 HTTP POST**：[BrowserScreen.tsx:46-66](../packages/web/src/screens/BrowserScreen.tsx#L46-L66) 每次点击、滚轮（未节流）、单字符按键都发起独立 `POST /:tab/input`；服务端（[index.ts:107-118](../plugins/browser/src/index.ts#L107-L118)）只支持 `click/scroll/text/key/goto/back`，缺少移动/拖拽/右键/双击、刷新、前进、关闭标签、Ctrl/Cmd 快捷键、粘贴与中文 IME。
- **固定 `1280×860` 视口与坐标写死**：[BrowserScreen.tsx:16-17,49-55](../packages/web/src/screens/BrowserScreen.tsx#L16-L17) 假设页面恒为 `1280×860`，在 360px 手机端缩放极小，也无法自动跟随 `window.open` 弹出的第三方登录窗。

### 2.3 进程、内存、代理与生命周期缺陷
- **每 profile 一个完整 Chromium 进程**：[plugins/browser/src/browser.ts:82-98](../plugins/browser/src/browser.ts#L82-L98) 对每个 `plugin/profile` 都执行 `launchPersistentContext`，冷启动慢且 NAS 内存占用随 profile 线性增长。
- **插件标签页阻止空闲回收**：[browser.ts:154-162](../plugins/browser/src/browser.ts#L154-L162) 的 `touch()` 只要存在任意 `t.owner.startsWith("plugin:")` 即永不关闭 Chromium，一旦插件异常未调 `close` 即长期泄露进程与内存；反之若简单一刀切 10 分钟回收，又会误杀 `sites` 最长 30 分钟的人工验证码等待（[plugins/sites/src/plugin.ts:44,246-260](../plugins/sites/src/plugin.ts#L44)）。
- **代理变更不生效**：代理仅在 `launch` 时读取一次（[browser.ts:85](../plugins/browser/src/browser.ts#L85)），且目前仅解析 `browser` 服务代理（[plugins/browser/src/index.ts:21-28](../plugins/browser/src/index.ts#L21-L28)、[context.ts:891-895](../packages/server/src/plugins/context.ts#L891-L895)），运行期修改代理或按 provider 路由均无法生效。
- **Agent 工具盲等与取消缺失**：[plugins/browser/src/tools.ts:54,61,82,88,103](../plugins/browser/src/tools.ts#L54) 多处硬编码 `sleep(1500/1000/500/700)`，且 `execute` 忽略 `_signal`（[tools.ts:39](../plugins/browser/src/tools.ts#L39)）。
- **已有路径迁移历史**：[config.ts:50-55](../packages/core/src/config.ts#L50-L55) 的 `ensureDataDirs` 仅在 `<data>/plugin-data/browser` 不存在时将 `<data>/browser-profile` 移入 `chromium-profile`；新方案必须处理目录已存在与旧 profile 残留的边界。

### 2.4 现有 `isExternal()` 语义错位
- 在 [plugins/browser/src/index.ts:43-44](../plugins/browser/src/index.ts#L43-L44) 中，第 43 行是 `label`，第 44 行当设置了 `cdp` 时无条件暴露 `external: true`；但实际上 [browser.ts:56](../plugins/browser/src/browser.ts#L56) 对非空 `profile`（所有插件 profile）仍然使用本地 Chromium。
- 而 [plugins/examples/scene-browser-search/src/index.ts:78-84](../plugins/examples/scene-browser-search/src/index.ts#L78-L84) 检查 `if (await ctx.browser.isExternal() === false) return;`，导致一旦主人为普通浏览配置了 `cdp`，`scene-browser-search` 会误判插件浏览器不隔离而直接拒绝识图上传（详见 §5.5）。

---

## 3. 分层平台架构与 `plugins/browser` 边界

### 3.1 模块布局

```text
packages/server/src/browser/
  chromium.ts     # findChromium()（从 plugins/browser/src/chromium.ts 迁入）
  auth.ts         # 集中授权：authorizeTabAccess(actor, tabId, grant?)、共享 WS/HTTP 同源/Cookie/Frame 校验原语
  proxy.ts        # 代理优先级解析、socks:→socks5: 规范化、HTTP 凭证拆解、认证 SOCKS5 拒绝校验
  migration.ts    # 版本化离线迁移事务（origin 清单扫描、离线路由拦截、覆盖率校验与回滚）
  service.ts      # BrowserService：共享 Chromium、隔离 Context、ephemeral tmpfs 实例、外部 CDP、
                  #                 storageState 原子持久化、可续期有界租约、原子容量预留与 LRU、权威 provider 解析
  actions.ts      # snapshot / click / fill / upload / act（含文档级独占 origin 锁）
  stream.ts       # BrowserStreamHub：每 Tab 单 CDP Screencast、10 字节二进制帧、CDP/Viewer 解耦背压、
                  #                 弹窗树跟踪、WS 与 SSE/POST 统一消息协议
  handoff.ts      # BrowserHandoffManager：声明式双模式状态机（attemptGen）、prepareCallback、
                  #                        handoffStart/Wait、TTL、Inbox/Chat 挂载与启动对账
  routes.ts       # /api/browser/* 路由、免会话窄域 /callback 端点、/api/browser/tabs/:id/ws 升级处理器

packages/web/src/components/browser/
  BrowserViewport.tsx      # 可复用 Canvas 渲染 + 完整桌面/移动/触摸仿真/IME/弹窗树/粘贴/WS↔SSE 切换
  BrowserHandoffModal.tsx  # 就地大尺寸内嵌接管模态框（全屏 / 在 /browser 打开 / 我已完成 / 取消）
  BrowserHandoffPanel.tsx  # 声明式双模式入口卡片（智能高亮推荐、模式切换、动态回调表单）

packages/web/src/screens/
  BrowserScreen.tsx        # 独立 /browser 管理页（全标签列表、新建/关闭、嵌入 BrowserViewport）

plugins/browser/           # 瘦身后的薄插件：仅注册 Agent 的 14 个 browser_* 工具与 session.ended 清理
```

### 3.2 权威 Provider 解析、启动顺序与句柄绑定

经核验 [seams.ts:305-317,525-561](../packages/core/src/seams.ts#L305-L317) 与 [context.ts:261-275](../packages/server/src/plugins/context.ts#L261-L275)：`SeamHub.register()` 在 `kind: "one"` 下仍允许多个 provider id 共存，现有逻辑直接取 `providers(BROWSER)[0]`，`order` 并不决定选择权；同时 [manager.ts:1133-1148](../packages/server/src/plugins/manager.ts#L1133-L1148) 的 `dependentsOf()` 只遍历受管插件。因此采用以下机制：

1. **启动顺序**：在 [main.ts:140-141](../packages/server/src/main.ts#L140-L141) 调用 `pluginManager.start()` **之前**，实例化 `BrowserService`、`BrowserStreamHub`、`BrowserHandoffManager`，并向 `app.seams` 注册平台默认 `reelix:browser@1` 提供者（id: `"builtin"`），确保 `missingSeams()`（[manager.ts:1054-1055](../packages/server/src/plugins/manager.ts#L1054-L1055)）在 `plugins/browser` 被关闭时依然满足。
2. **完整平台 `ProviderOwner`**：平台提供者实现完整 `ProviderOwner` 接口（`plugin: "reelix:browser"`、`builtIn: true`、`order: 0`、`isOpen()`、`signal`、`track()`、`onFailure()`），绑定到服务器 `shutdown()` 生命周期；同步更新 `PluginManager.dependentsOf()` 正确识别平台提供者（禁止尝试像插件一样停用它）。
3. **单一权威解析器 `resolveBrowserProvider(app)`**：参照 `downloader` / `media_server` / `translator` / `speech` 模式，严格按 `config.browser.provider` 选取：
   - `"builtin"`（默认）或空值：使用平台默认引擎；
   - 其他 id：查找已注册且活跃的对应第三方 `reelix:browser@1` 提供者；若尚未激活或被卸载，则返回明確不可用错误（`no_browser`），**不静默回退到另一套 Cookie 环境**以免破坏隐私/登录态预期。
4. **句柄与 Generation 绑定**：每次 `open()` 返回的不透明 `page` 句柄在服务端内部绑定 `(pluginId, providerId, providerGeneration)`。后续 `act()` / `close()` 永远路由回**创建该页的原 provider 实例**；只有当原 provider **停止/注销**（generation 失效）时，才拒绝后续操作并清理记录，绝不跨 provider 误操作。
5. **配置变更策略**：运行期切换 `config.browser.provider` **仅影响新建 `open()`**。已打开的旧句柄只要其原 provider 仍在线，就继续绑定在原活跃 generation 上直到显式关闭或空闲淘汰。

### 3.3 配置模型、`OWNER_SETTINGS` 保护与存在性感知迁移

在 [packages/core/src/config.ts](../packages/core/src/config.ts) `ConfigSchema` 中新增顶层 `browser` 段，并**在 Phase 1 将 `"browser"` 加入 `OWNER_SETTINGS`（[config.ts:564](../packages/core/src/config.ts#L564)）**：

```ts
browser: Type.Object({
	/** 底层 reelix:browser@1 引擎："builtin" 或第三方提供者 id。 */
	provider: Type.String({ default: "builtin" }),
	/** 本地 Chromium 可执行文件路径；空值自动探测系统或 Playwright 缓存。 */
	chromium: Type.String({ default: "" }),
	/** 是否以有头模式启动（仅调试用，容器默认 false）。 */
	headed: Type.Boolean({ default: false }),
	/** 外部浏览器 CDP 调试地址；仅用于普通浏览（主人/Agent），不用于插件 profile 与 OAuth 临时上下文。 */
	cdp: Type.String({ default: "" }),
	/** 单个 Context 空闲回收时间（分钟）；无活跃 Context 时自动关闭 Chromium 进程。 */
	idle_minutes: Type.Integer({ default: 10, minimum: 1, maximum: 240 }),
	/** 同时驻留内存的最大活跃 Context 数量（超出按 LRU 落盘淘汰非锁定 Context）。 */
	max_contexts: Type.Integer({ default: 6, minimum: 1, maximum: 32 }),
	/** 非 tmpfs 宿主上是否允许内置浏览器运行临时 OAuth（默认 false，缺 tmpfs 时降级为外部浏览器）。 */
	allow_disk_ephemeral_oauth: Type.Boolean({ default: false }),
}, { default: {} }),
```

**Owner-only 安全与校验规则**：
- `"browser"` 加入 `OWNER_SETTINGS` 后，Agent 通过 `config.set` 修改点分路径（如 `browser.chromium`、`browser.cdp`、`browser.provider`）**或整体替换 `browser` 对象**时，均经 `settingNeedsOwner()` 强制要求主人审批。
- `browser.cdp` 仅允许 `http:` / `https:` / `ws:` / `wss:` 协议，若 URL 含内嵌账号密码则在日志/配置摘要中脱敏；`browser.chromium` 校验路径存在且可执行；`idle_minutes`、`max_contexts` 强制正整数边界。
- 回归测试同时覆盖点分路径与整对象替换两种 `config.set` 攻击面。

**存在性感知（Presence-aware）旧配置迁移**：
- 在 [config.ts:402-405,455-469](../packages/core/src/config.ts#L402-L405) 的**原始 YAML 解析后、`Value.Default(ConfigSchema, ...)` 填充默认值之前**执行一次性迁移：通过 `Object.hasOwn(raw.browser, key)` 判断是否已显式配置——若用户显式设置了 `browser.headed: false` 或清空了 `browser.cdp: ""`，**绝不再从旧 `plugins.browser.*` 回填覆盖**。
- 将 `REELIX_CHROMIUM` 环境变量映射从 [plugins/browser/package.json:23-26](../plugins/browser/package.json#L23-L26) 移入核心启动流程（[packages/core/src/container.ts](../packages/core/src/container.ts) / [config.ts](../packages/core/src/config.ts)），并从瘦身后的 `plugins/browser` 重新生成空的 `settings.schema.json`。
- 在 `config.web`（[config.ts:203-213](../packages/core/src/config.ts#L203-L213)）新增受 `OWNER_SETTINGS` 保护的 `public_url` 可选配置（仅允许规范 `http:`/`https:` origin，用于插件 `prepareCallback()` 生成可信回调地址，见 §4.4）。
- 在 Settings 界面中保留独立的「浏览器」设置与「浏览器代理」条目（在 [media.ts:771-779](../packages/core/src/ops/media.ts#L771-L779) 的 `proxy.services` 中独立注册 `"browser"`，不依赖 `plugins/browser` 是否启用）。

### 3.4 薄插件 `plugins/browser` 与服务端受限 `AgentBrowserCapability`

由于 14 个 `browser_*` 工具依赖会话级标签页管理、鼠标手势与 `cwd` 文件读写，而 [packages/plugin/src/index.ts:237-248](../packages/plugin/src/index.ts#L237-L248) 中的 `session.browser()` 只是单轮任务的临时授权（`profile` + secret 读取器），不是浏览器服务；同时 `reelix:browser@1` 也不暴露 `cwd` 文件与鼠标拖拽等私有接口：

- **拆分公开授权元数据与内部 secret 解析器**：现有 [packages/plugin/src/index.ts:238-245](../packages/plugin/src/index.ts#L238-L245) 的 `BrowserGrant` 直接暴露了 `.secret(name)` 读取原始密钥，[host.ts:643](../packages/server/src/agent/host.ts#L643) 与 [pi.ts:95](../packages/server/src/plugins/pi.ts#L95) 将其传给扩展。Phase 1 将其拆分为：
  - 公开 `BrowserGrant`（仅含脱敏元数据 `{ plugin, profile, secrets: string[] }`，**移除 `.secret()` 方法**）；
  - 服务端内部 `InternalBrowserGrant`（保留 secret 解析能力，仅在平台内部 `AgentBrowserCapability.typeSecret()` 中读取）。
- **内部受限能力注入**：在 [packages/server/src/plugins/pi.ts](../packages/server/src/plugins/pi.ts) 中新增仅面向受信任内置 `browser` 插件注入的内部能力 `AgentBrowserCapability`（**不挂在公共 `PluginContext` 上，也不向第三方或 `process` 插件开放**），由服务端实现并持有 `BrowserService` 引用：
  - `tabFor(threadId)` / `newTab(threadId)` / `tabsOf(threadId)` / `release(threadId)`（内部每次调用动态读取当前轮 `session.browser()` 授权決定 profile，绝不跨轮缓存旧授权）
  - `snapshot(tabId, signal)` / `goto(tabId, url, signal)` / `click(tabId, target, opts, signal)` / `mouse(tabId, gesture, signal)` / `pressKey(tabId, key, signal)` / `wait(tabId, opts, signal)` / `eval(tabId, expr, signal)`
  - `typeText(tabId, target, text, signal)` 与 **`typeSecret(tabId, target, secretName, signal)`**（在平台内部完成 secret 解析与文档级独占 origin 锁校验，见 §8，**原始 secret 永不返回给插件/工具层**）
  - `screenshotToCwd(tabId, cwd, opts, signal)` / `downloadToCwd(tabId, target, cwd, signal)` / `uploadFromCwd(tabId, target, relPath, cwd, signal)`（严格 `realpath` 校验限定在会话 `cwd` 内部，拒绝符号链接越界）
  - `waitForAnswer(inboxId, minutes, signal)`（受 `AbortSignal` 驱动，且自动维持关联页面租约，见 §5.4）
- **Manifest 变更**：`plugins/browser/package.json` 改为仅声明 `uses.events: ["session.ended"]`、`uses.pi: true`、`requires.seams: ["reelix:browser@1"]`（不再 `provides: ["reelix:browser@1"]`，也不再包含 `env.REELIX_CHROMIUM`）。
- **停用与释放**：当主人在 `Settings → Plugins` 关闭 `plugins/browser` 时，自动调用 `releaseAllAgentTabs()` 释放全部 Agent 会话租约，但**完全不影响**主人 `/browser` 页、模型 OAuth 登录及 `sites` 等其他插件。
- **工具层升级**：
  - 移除 `tools.ts:54,61,82,88,103` 中硬编码的 `sleep(1500/1000/500/700)`，改为短周期 DOM/网络稳定探测（上限 1.5s–3s）；
  - 使用 Playwright 1.65 已支持的 `signal` 参数透传 `page.goto`、`locator.click`、`waitForEvent` 与自定义等待定时器，用户点停止立即中断。

### 3.5 API 路由迁移策略

- 新平台路由统一挂载在 `/api/browser/*`（受现有 `http.ts:127-143` 保护；免会话的 `/api/browser/handoffs/:id/callback` 例外见 §4.4）及 WebSocket `/api/browser/tabs/:id/ws`（独立 `upgrade` 鉴权，见 §6.2）。
- **Phase 1 兼容保障**：在 Phase 2 前端切换完成前，由平台路由层继续完整保留旧 `/api/plugins/browser/*` 四个端点（`GET /tabs`、`POST /open`、`GET /:tab/stream`、`POST /:tab/input`），保证现有测试与前端零中断；Phase 2 完成后标为废弃别名，并在授权层与新路由完全一致（禁止通过旧别名绕过 `ephemeral` 的 `viewGrant` 检查！）。
- **`findChromium` 兼容再导出**：在全部 11+ 个调用方（如 `ui.e2e.ts`、`ui-live.e2e.ts`、`plugin-screen.e2e.ts`、`scene-finder.e2e.ts`、`ui-chat.e2e.ts`、`sites.test.ts`、`strategy.test.ts`）迁移前，保留 `plugins/browser/src/chromium.ts` 作为对 `packages/server/src/browser/chromium.ts` 的薄再导出。

---

## 4. 统一平台抽象：Browser Handoff（声明式双模式 + 差异化回调契约）

### 4.1 权限模型与 `viewGrant`（集中授权）

在 `packages/server/src/browser/auth.ts` 中定义唯一授权函数 `authorizeTabAccess(actor, tabId, grant?)`，**`handoffId` 仅作为不透明标识符，绝不当作 bearer 凭证**：

| Tab 类别 | `GET /api/browser/tabs` 可见 | WS / SSE / POST 控制 | Agent 工具可访问 | 插件 `ctx.browser` 可访问 |
| --- | --- | --- | --- | --- |
| `owner`（`system:default`） | 仅已登录主人 | 仅已登录主人 | 否（Agent 有自身 tab，但共享 `system:default` profile） | 否 |
| `agent:<threadId>` | 仅已登录主人 | 仅已登录主人 | 仅所属 `threadId` 会话 | 否 |
| `plugin:<id>/<profile>` | 仅当挂有活跃 handoff（显示脱敏标题/状态）或主人主动打开诊断视图 | 仅已登录主人（挂接 handoff 时校验对应 `handoffId` 仍未终结） | 仅当前轮持有该 profile 的 `session.browser()` 授权 | 仅创建它的 `pluginId` + 匹配 `providerGeneration` |
| `ephemeral:<handoffId>`（如模型 OAuth） | **永不出现在列表** | 仅已登录主人 **且** 持有由 `POST /api/browser/handoffs/:id/start-builtin` 下发的短期随机 **`viewGrant`**（以 `HttpOnly; SameSite=Strict; Path=/api/browser`、`Secure`（HTTPS 时）Cookie **`reelix_browser_grant`** 承载，绑定 `sessionCookieHash` + `handoffId` + `attemptGen` + 弹窗树 `rootTabId`） | **永不可访问** | **否（禁止任何插件访问模型 OAuth 临时上下文）** |

使用 `HttpOnly` Cookie 承载 `viewGrant` 可同时覆盖原生 `WebSocket`、`EventSource` 与同源 `fetch`（`POST input`/`ack`），避免把凭证暴露在 URL query 或 JS 可读存储中。模式切换或重新进入 `start-builtin` 时立即轮换并覆写旧 `reelix_browser_grant`；Handoff 进入终态、切换为外部模式、注销登录（`/api/logout`）或改密码（`/api/password`）时，立即清除 Cookie、吊销服务端 `viewGrant`、断开全部 WS/SSE 并清空/归零 `BrowserStreamHub` 中缓存的该 tab 最新帧。所有传输层与控制入口（WS `upgrade`、SSE `stream`、POST `input`/`ack`、弹窗切换、首帧截图、`meta` 读取）统一经 `authorizeTabAccess` 放行。

### 4.2 核心 TypeScript 类型契约与脱敏投影

```ts
export type HandoffMode = "builtin" | "external";

export type HandoffState =
	| "pending"          // 已创建，等待选择模式
	| "starting_builtin" // 正在异步创建/绑定内置 Context 与 Tab（防并发切换竞态）
	| "active_builtin"   // 内置浏览器模态框进行中
	| "active_external"  // 外部浏览器进行中，等待回调或手动提交
	| "completing"       // 候选结果校验/凭证交换中（单向锁防重复提交）
	| "completed"        // 成功终态
	| "cancelled"        // 取消终态
	| "expired"          // TTL 到期终态
	| "failed";          // 不可恢复失败终态

export type HandoffViewport = "auto" | "desktop" | "mobile";

export type BuiltinCompletionRule =
	| { kind: "url_match"; prefix?: string; regex?: string; captureUrl?: boolean }
	| { kind: "cookie_present"; origin: string; names: string[] }
	| { kind: "dom_absent"; selector: string }
	| { kind: "signal" }; // 由后端外部信号触发（如 pi-ai callback server 完成）

export type BuiltinHandoffSpec = {
	url: string; // 仅允许 http: / https:
	ephemeral?: boolean;
	profile?: string; // 插件侧仅允许自有 profile（匹配 PROFILE 正则）
	proxy?: string;
	proxyBypass?: string;
	viewport?: HandoffViewport;
	completion?: BuiltinCompletionRule[];
	/** 多条 completion 规则的组合语义，默认 "any"（任一命中即触发校验）。 */
	completionMatch?: "any" | "all";
	/** 允许用户点击「我已完成」提交候选完成（若同时有 completion 规则，仍可交由后端校验）。 */
	allowManualConfirm?: boolean;
};

export type ExternalCallbackSpec =
	| {
		kind: "manual_input";
		label: string;
		placeholder?: string;
		secret?: boolean;
		hint?: "redirect_url" | "code" | "token" | "cookie" | "text";
	}
	| {
		kind: "device_code";
		userCode: string;
		verificationUri: string;
		expiresInSeconds?: number;
	}
	| {
		kind: "http_callback";
		/** 来自 prepareCallback() 预分配的一次性回调 ID（插件侧必填，绑定单次尝试）。 */
		callbackId: string;
		callbackUrl: string;
		loopback?: boolean;
	}
	| { kind: "confirm"; label?: string };

export type ExternalHandoffSpec = {
	url: string;
	instructions?: string;
	callbacks: ExternalCallbackSpec[];
};

/** 编译期 + 运行时强制至少声明 builtin 或 external 之一。 */
export type HandoffModes =
	| { builtin: BuiltinHandoffSpec; external?: ExternalHandoffSpec }
	| { builtin?: BuiltinHandoffSpec; external: ExternalHandoffSpec };

export type HandoffRequest = HandoffModes & {
	/** 调用方由服务端派生（插件固定为 plugin:<id>，拒绝客户端伪造）。 */
	title: string;
	description?: string;
	dedupeKey?: string;
	presentation: "foreground" | "background";
	ttlSeconds?: number; // 默认 900（15 分钟），上限 3600（60 分钟）
	inbox?: { urgent?: boolean; image?: Uint8Array; threadId?: string; jobRunId?: string };
	/** 插件可选：将自己已打开的 page 租约移交给 Handoff，避免 finally 提前关页。 */
	transferPage?: string;
};

/** 允许出现在列表 API 与 SSE 中的极简脱敏摘要（不含任何 URL、回调参数、错误原文）。 */
export type HandoffSummary = {
	id: string;
	owner: string;
	title: string;
	state: HandoffState;
	modes: HandoffMode[];
	recommendedMode?: HandoffMode;
	expiresAt: string;
	inboxId?: string;
	threadId?: string;
};

/** 仅单条 GET /api/browser/handoffs/:id 返回（强制 Cache-Control: no-store）。 */
export type HandoffDetail = HandoffSummary & {
	description?: string;
	attemptGen: number;
	builtin?: { viewport: HandoffViewport; allowManualConfirm: boolean; ephem?: boolean };
	external?: ExternalHandoffSpec;
	/** 仅当存在 open 提示/错误时返回经脱敏的短文案。 */
	error?: string;
	/** 仅非 ephemeral 或已持有 viewGrant 时暴露 tabId。 */
	tabId?: string;
};

export type HandoffResult =
	| {
		status: "completed";
		mode: HandoffMode;
		input?: string;
		callbackParams?: Record<string, string>;
		finalUrl?: string;
	}
	| { status: "retryable_error"; error: string }
	| { status: "cancelled" | "expired" }
	| { status: "failed"; error: string };

/** handoffWait() 返回值：包含需调用方校验的 candidate 分支与最终终态。 */
export type HandoffWaitResult =
	| {
		status: "candidate";
		attemptGen: number;
		mode: HandoffMode;
		input?: string;
		callbackParams?: Record<string, string>;
		finalUrl?: string;
	}
	| Exclude<HandoffResult, { status: "retryable_error" }>;
```

### 4.3 完整状态机、`attemptGen` 与候选校验循环

每条 Handoff 维护单调递增的 **`attemptGen`**（模式尝试代次）。任何异步启动完成、WS/SSE 通知或 HTTP 回调若携带过期 `attemptGen`，一律丢弃并返回 `409 Conflict`。

| 当前状态 | 触发事件 | 下一状态 | 副作用与竞态处理 |
| --- | --- | --- | --- |
| `pending` | `POST start-builtin` | `starting_builtin` → `active_builtin` | `attemptGen++`；原子预留容量并创建/复用 Tab，签发/轮换 `reelix_browser_grant` Cookie；若启动期间被 `cancel` / `start-external` 切走，异步返回后见 `attemptGen` 过期立即销毁刚建的 Tab |
| `starting_builtin` | 内置启动失败（缺 tmpfs / 容量满 / 进程异常） | `pending`（有外部模式时）或 `failed`（仅内置模式时） | 释放预留槽位并清空 `viewGrant`，返回脱敏错误提示供用户切换外部模式或重试 |
| `starting_builtin` | `POST start-external` | `active_external` | `attemptGen++`；吊销 `viewGrant`；异步启动完成时见 `attemptGen` 过期立即销毁新 Tab 并释放槽位 |
| `pending` | `POST start-external` | `active_external` | `attemptGen++`；记录当前外部模式尝试，激活对应回调监听 |
| `active_builtin` | `POST start-external` | `active_external` | `attemptGen++`；吊销旧 `viewGrant` 并清帧；作废旧尝试的 `callbackId`（重进需重签）；非 `ephemeral` 共享页面可保留租约或仅关临时视图 |
| `active_external` | `POST start-builtin` | `starting_builtin` → `active_builtin` | `attemptGen++`；作废旧外部尝试的 `callbackId`（迟到回调一律 `409`） |
| `pending` / `active_builtin` / `active_external` | 后端外部信号（如 `pi-ai` 回调完成或失败） | `completed` / `failed` | 跳过手动提交直接由权威 worker 结算，清理临时 Context 与 `viewGrant` |
| `active_builtin` | 自动 `completion` 命中 / `POST complete` | `completing` | 加同步状态锁；记录 `prevState = "active_builtin"` |
| `active_external` | `POST submit` / `GET callback`（合法 `nonce` + 当前 `attemptGen`） | `completing` | 同步锁消费 `nonce`（一次性）；记录 `prevState = "active_external"` |
| `completing` | 调用方 `handoffComplete(id, attemptGen)` / 外部 `resolveSignal(ok)` | `completed` | 清理临时 `ephemeral` Context、吊销 `viewGrant`、更新关联 Inbox 为已处理、广播状态 |
| `completing` | 调用方 `handoffReject(id, attemptGen, error)`（可重试校验失败） | 回到 `prevState`（`active_external` / `active_builtin`） | 返回脱敏错误文案，允许用户重输或切换模式重试（仅当尚未进入不可逆凭证交换） |
| `completing` | 调用方 `handoffFail(id, attemptGen, error)`（不可逆失败） | `failed` | 清理资源，通知前端需重新发起登录/Handoff |
| `completing`（不可逆交换中） | `POST cancel` | 等待交换结果（`completed` / `failed`）或 `cancelled` | 若不可逆凭证交换已成功，以真实终态 `completed` 为准（绝不伪报已取消）；若尚未提交交换则转 `cancelled` |
| 任意其他非终态 | `POST cancel` / 调用方 `signal.abort` | `cancelled` | `attemptGen++`；终态清理唯一归属 `BrowserHandoffManager.finalize()`，绝不二次清理 |
| 任意非终态 | TTL 定时器到期 | `expired` | 同上；若已处于 `completing` 且已完成凭证交换则以真实终态为准 |

**候选提交与校验解耦**：`handoffWait(handoffId, options)` 返回 `HandoffWaitResult`（含 `status: "candidate"` 与 `attemptGen`），调用方在循环中完成校验后调用代次绑定的 `handoffComplete(id, attemptGen)`、`handoffReject(id, attemptGen, error)` 或 `handoffFail(id, attemptGen, error)` 结算；这些操作均为纯数据 RPC（已注册 `CONTEXT_CALLS`，无闭包，完整支持 `process` 插件）。`handoff()` 便捷封装仅用于返回最终终态 `HandoffResult`。

### 4.4 两类 OAuth 回调与窄域免会话端点

1. **`model-worker` 自建 Loopback 回调（`pi-ai` 多服务商实测矩阵）**：
   已核验安装的 `@earendil-works/pi-ai/dist/auth/oauth/*` 行为各不相同，**绝不能**仅凭 `auth_url` 或访问域名推断回调可用性：

   | Provider（`pi-ai`） | 源码行为 | 对 Handoff 设计的约束 |
   | --- | --- | --- |
   | Anthropic（浏览器模式） | `anthropic.js:114-169`：允许回调服务启动失败并回退手动粘贴 | `manual_input` 需随 `manual_code` prompt 动态可用 |
   | Anthropic（copy-code 模式） | `anthropic.js:172-201`：发出 `auth_url` 且**强制**要求手动粘贴 code | 即使在内置浏览器模式下也**必须**保留 `manual_input` 输入框 |
   | OpenAI ChatGPT | `openai-chatgpt.js:195-249`：独立回调服务，固定端口 `1455` 被占时直接失败 | 需串行化共享 `1455` 端口的并发登录 |
   | OpenAI Codex | `openai-codex.js:263-339`：先发 `select` 选项（此时尚无 URL），提供 device / browser 双方式；无回调服务时仍可继续 | 需先保留无模式登录态，待发出 URL / 设备码后再创建或激活 Handoff；按实际 prompt 开放手动输入 |
   | Google AI Ultra | `google-ai-ultra.js:98-145`：要求粘贴**完整回调 URL**，且附加额外 notice | 完整保留 `info` 通知、指令与 placeholder，提示粘贴完整 URL |
   | Radius | `radius.js:113-142, 225-243`：先发 `select` 选项，支持 **`device_code` 授权**与纯回调浏览器授权；浏览器流**不发出** `manual_code` prompt | 需保留 pre-URL `select` 状态与设备码视图；浏览器流不可强行显示无效的手动粘贴框，远程访问强引导内置浏览器 |
   | OpenRouter | `openrouter.js:103-144`：动态随机回调路径，在回调内直接完成交换 | 回调一经抵达即不可重试，交换失败需重开登录 |

   - 内置浏览器 Context 显式设置 `proxyBypass: "localhost,127.0.0.1,[::1]"`，使上述 `localhost`/`127.0.0.1` 回调在同容器内直接命中 `model-worker`。
   - **以 `ProviderLogins` 为权威状态源**：每条事件与回答严格关联 `(loginId, questionId)`；**显式区分三件事**：(a) prompt `withdraw`（仅撤回当前提问，token 交换仍可能失败）、(b) 授权阶段结束（关闭模态框与销毁临时 Context）、(c) `signIn()` 后续的 `runtime.refresh()` 与模型目录拉取（在 `Providers.tsx` 显示「正在同步模型…」）。
   - **端口冲突与取消对账**：对共享固定端口 `1455` 的并发登录加互斥队列；取消或被新登录替代后丢弃过期 worker 结果，并在 `model-proxy.ts` 最长 20 秒的 unwind 窗口后与 `runtime` 真实凭证状态对账。若 `manual_code` 已被消费且交换失败，直接置 `failed` 要求重新登录。

2. **通用插件 `http_callback`（两步预分配 + 单次尝试绑定 + 窄域免会话路由）**：
   - 为解决「插件必须先拿到回调 URL 才能拼出授权跳转 URL」的鸡生蛋问题，SDK 提供 **`ctx.browser.prepareCallback({ ttlSeconds? }) -> { callbackId, callbackUrl, expiresAt }`**（同时支持在 `external.url` 中使用服务器替换的 `{{callbackUrl}}` 占位符）。
   - **单次尝试绑定**：插件 `http_callback` **必填 `callbackId`**；服务端将其绑定到创建插件 `pluginId` 与唯一一次 `handoff` 尝试代次 `attemptGen`。模式切换或重新进入外部模式时，旧 `callbackId` 立即作废（迟到请求返回 `409 Conflict`），插件需重新调用 `prepareCallback()` 并重签授权 URL。
   - **可信回调基址**：仅从 `config.web.public_url`（或经 `originAllowed` 验证的发起请求 origin）拼装；未配置且无有效公网地址时明确报错拒绝生成，绝不拼接伪造 host。
   - **窄域路由注册**：在 [http.ts:127-143](../packages/server/src/http.ts#L127-L143) 的 `/api/*` 登录态中间件**之前**，单独注册唯一免会话路径 `GET /api/browser/handoffs/:id/callback`：
     - 严格校验 `callbackId`/`id`、一次性随机 `nonce`（`crypto.timingSafeEqual`）、未过期且 `attemptGen` 匹配；
     - 仅提取白名单 query 字段（如 `code`、`state`、`error`、`error_description`）在内存中交付对应插件；
     - 响应强制 `Cache-Control: no-store`、`Referrer-Policy: no-referrer`、`Content-Security-Policy: default-src 'none'`，禁止借此访问任意其他 API；
     - 在部署文档 [docs/deployment.md](deployment.md) 中补充反代脱敏日志提醒（隐藏 `/callback` 的 query string，符合 [RFC 9700 §4.3](https://www.rfc-editor.org/rfc/rfc9700.html#section-4.3)）。

### 4.5 Handoff REST API 与 Inbox/Chat 事件同步

| 方法与路径 | 鉴权与缓存 | 说明 |
| --- | --- | --- |
| `GET /api/browser/handoffs` | Owner Cookie + 同源 | 返回 `HandoffSummary[]`（仅脱敏字段） |
| `GET /api/browser/handoffs/:id` | Owner Cookie + 同源，`no-store` | 返回 `HandoffDetail`（仅当授权通过） |
| `POST /api/browser/handoffs/:id/start-builtin` | Owner Cookie + 同源，`no-store` | 启动/切到内置模式，写入 `HttpOnly` `reelix_browser_grant` Cookie，返回 `{ tabId, view }` |
| `POST /api/browser/handoffs/:id/start-external` | Owner Cookie + 同源，`no-store` | 启动/切到外部模式（`attemptGen++`，清除旧 `reelix_browser_grant` Cookie），返回 `{ view }` |
| `POST /api/browser/handoffs/:id/submit` | Owner Cookie + 同源 | 提交外部 `manual_input` / `confirm`（敏感值不入账本） |
| `POST /api/browser/handoffs/:id/complete` | Owner Cookie + 同源 | 内置模式手动「我已完成」提交校验 |
| `POST /api/browser/handoffs/:id/cancel` | Owner Cookie + 同源 | 取消并触发终态清理 |
| `GET /api/browser/handoffs/:id/callback` | **免 Cookie**，`nonce` 恒定时间校验，`no-store` | 插件 `http_callback` 窄域接收端（见 §4.4） |

`/api/events` SSE 仅广播极简事件 `{ type: "browser_handoff", id, state }`，不含任何 URL、授权码或错误细节。

---

## 5. 共享 Chromium 进程、隔离 Context、代理与持久化存储

### 5.1 Playwright 共享进程、代理规范化与 Zero-Disk OAuth 部署要求

经核验 `playwright-core@1.65.1`（`node_modules/playwright-core/lib/coreBundle.js:40109-40114, 40192-40205, 41704-41708`）：
- `chromium.launch({ executablePath, headless, downloadsPath, args })` **无需传入 `per-context` 占位符**（Playwright 内部会将其归一化为空），直接省略全局 `proxy` 即可通过 `browser.newContext({ proxy, ... })` 在 CDP `Target.createBrowserContext` 中按 Context 独立指定 `proxyServer` 与 `proxyBypassList`。
- **Loopback 绕过约束**：需要命中容器内 `127.0.0.1` 的 Context（尤其是模型 OAuth）**显式设置** `proxy.bypass = "localhost,127.0.0.1,[::1]"`，避免 Playwright 自动插入 `<-loopback>`（见 `coreBundle.js:40196`）。
- **代理优先级与规范化（`packages/server/src/browser/proxy.ts`）**：
  1. 优先级（**区分显式 `"none"` 与未配置**）：模型 OAuth 登录**启动瞬间捕获一次**的 `config.proxy.models[provider]`（若显式设为 `"none"` 则保持直连，**绝不**向下回退到插件或 `browser` 服务代理；若为 `"default"` 取 `config.proxy.default`）→ 插件专属代理（复用现有服务 ID 约定：`config.proxy.per_service[pluginId]`，见 [http.ts:11-22](../packages/core/src/http.ts#L11-L22) 与 [media.ts:775](../packages/core/src/ops/media.ts#L775)，同样区分 `"none"` 显式直连）→ `browser` 服务代理（`config.proxy.per_service["browser"]` / `config.proxy.use_for` 含 `"browser"`）→ 直连。
  2. 协议与凭证规范化：将 Reelix 允许的 `socks:` 统一归一化为 `socks5:`；若 HTTP/HTTPS 代理 URL 含 `username:password`，按 Playwright 要求拆解为独立 `{ server, username, password }` 字段（`coreBundle.js:53364-53381`）。
  3. **带认证 SOCKS5 拒绝**：Chromium 不原生支持带账号密码的 `socks5://`/`socks4://`，检测到立即抛出明确 `ReelixError("unsupported_proxy", ...)`，绝不静默直连泄漏 IP。
- **诚实的 Zero-Disk 临时 OAuth 保障（P0.3）**：
  - Playwright `chromium.launch` 会在**启动 Node 进程自身**的 `os.tmpdir()` 下预建 `playwright-artifacts-*` 与 `playwright_chromiumdev_profile-*`（`coreBundle.js:41569-41584, 41611-41619`），仅靠给 Chromium 传 `env.TMPDIR` 或不调 `storageState()` 不足以构成零落盘保证。
  - **专用 Ephemeral 启动器子进程**：模型 OAuth 的 `ephemeral` Context 通过独立 Node 启动器子进程（`packages/server/src/browser/ephemeral-launcher.ts`）启动，在**导入 `playwright-core` 之前**即把子进程的 `env.TMPDIR` 固定到经运行时校验为内存文件系统（Linux tmpfs，如 `/dev/shm`）且权限 `0o700` 的受管目录 `<tmpfs>/reelix-ephemeral-<attemptId>`，并将 `artifactsDir` 显式指向同一根目录下：
    - 启用 `acceptDownloads: false`、`--disable-crash-reporter`、`--no-crash-upload`、`--disk-cache-size=1`、`--media-cache-size=1`，关闭 tracing / HAR / 视频录制；
    - 每次终态销毁 Context、退出子进程并清理 `<tmpfs>/reelix-ephemeral-<attemptId>`；服务端启动时扫描并清理遗留的 `reelix-ephemeral-*` 孤儿根目录，并以测试验证子进程异常退出后的清理行为。
  - **非 tmpfs 宿主策略**：若部署环境缺少可校验的内存盘，默认**禁用内置浏览器 OAuth**并清晰引导走外部本机浏览器授权；只有当主人在 `OWNER_SETTINGS` 中显式设置 `browser.allow_disk_ephemeral_oauth: true`（默认 `false`）时才允许回退到普通临时磁盘目录。
  - **边界说明**：此处零落盘约束针对浏览器运行期 Cookie 与会话痕迹；授权成功后 `pi-ai` 仍按设计将长期 OAuth token 写入 `<data>/pi/auth.json`；OS 多用户隔离（`reelix-agent`/`reelix-plugin`）在容器启用 `ISOLATION`（[isolation.ts:5-24](../packages/server/src/isolation.ts#L5-L24)）时生效，其余环境由 `0o700`/`0o600` 文件权限兜底。

### 5.2 规范 Profile 身份、互斥磁盘布局与管理器级锁

解耦「Profile 规范身份」与「Tab 所有者」，避免目录冲突：

| Profile 类别 | 规范 Key | 磁盘路径（`<data>/browser/`） | 说明 |
| --- | --- | --- | --- |
| 普通浏览（主人 + Agent 默认） | `system:default` | `profiles/system/default/storageState.json` | 保持现有主人与 Agent 共享默认 profile 行为（Tab 仍按 `owner` / `agent:<threadId>` 分离） |
| 插件 profile | `plugin:<pluginId>:<profile>` | `profiles/plugins/<pluginId>/<profile>/storageState.json` | 与 `system/` 物理分离，杜绝插件 id 与保留名冲突 |
| 临时无痕（如模型 OAuth） | `ephemeral:<handoffId>` | 无磁盘路径（仅内存盘 tmpfs） | 终态即销毁 |

- **管理器级锁与代次**：`profileLocks: Map<ProfileKey, AsyncLock>` 和 `profileGenerations: Map<ProfileKey, number>` 保存在 `BrowserService` 顶层（**不挂在活跃 Context 对象上**），保护「Context 启动前的迁移」「运行期防抖保存」「删除与重建」全链路串行化。
- **代理变更热重建**：再次获取某 `ProfileKey` 且有效代理/bypass 已变更时，在互斥锁内等待活跃独占操作结束 → 原子持久化当前快照 → 关闭旧 Context → 用新代理重建。
- **删除竞态保护（`removeProfile`）**：先将 `profileGeneration++`，取消挂起的防抖保存定时器，关闭关联 Tab/Context，并在删除前/保存提交前二次校验 `generation` 一致，防止延迟保存把已删除的 Cookie 又写回磁盘。

### 5.3 `storageState` 持久化边界与版本化离线迁移事务

- **持久化边界（诚实声明）**：
  - `context.storageState({ indexedDB: true })`（已核验 `types.d.ts:10750-10779`）**会保留**：Cookies（含 `HttpOnly` 与捕获瞬间仍有效的 session cookies）、`localStorage` 与 `IndexedDB`；
  - **不保证保留**：`sessionStorage`、Service Worker 注册、HTTP 磁盘缓存、完整 TLS/设备指纹与部分站点短期验证态；旧版重启后已失效的 session cookie 亦无法凭空恢复。部分严格站点在迁移或重启后可能需要重新验证一次。
  - `credentials: true`（虚拟 WebAuthn）**默认关闭**，以免破坏真实认证器。
- **具体的脏状态检测与原子落盘**（Playwright 公开 `BrowserContext` API 无通用 cookie-change 事件）：
  - 脏标记触发源：`page.on("framenavigated")`、`page.on("load")`、`page.on("response")` 含 `set-cookie` 头、插件 `act()` 写操作完成、Handoff 完成、Context 关闭前；
  - 防抖 10 秒后序列化写入同目录临时文件 `storageState.json.tmp.<rand>`（权限 `0o600`）→ `fsync(file)` → `rename` → **`fsync(parentDir)`**；写失败时保留原文件、记录告警并在下次触发重试。
- **版本化离线迁移事务（`migration.json`）**：
  由于 Playwright 仅采集其**已访问 origin 集合**中的 `localStorage` 与 `IndexedDB`（`coreBundle.js:24454-24459, 53812-53852`），若仅打开旧 `launchPersistentContext` 在 `about:blank` 导出将**静默丢失所有 origin 存储**：
  1. 同时探测 [config.ts:50-55](../packages/core/src/config.ts#L50-L55) 遗留的 `<data>/browser-profile`（即使 `<data>/plugin-data/browser` 已存在也要探测！）以及 `<data>/plugin-data/browser/chromium-profile` 与 `<data>/plugin-data/browser/profiles/<plugin>/<profile>`。
  2. **隔离拷贝与 Origin 清单**：在**临时隔离拷贝**上操作（绝不直接修改或污染旧源目录）；扫描旧目录磁盘元数据（`Local Storage/leveldb`、`IndexedDB/*.indexeddb.leveldb`、Cookies 域名）及调用方已知 origin（如 `sites` 已配置的站点 origin）。
  3. **强制离线导出**：以 `launchPersistentContext` 无头打开隔离拷贝，启用 **`offline: true`** 与 **`serviceWorkers: "block"`**，并在**首次导航前**挂接 `context.route("**/*", r => r.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html>" }))`（彻底杜绝外网请求与 Service Worker 绕过）；逐一 `goto(origin)` 使 Playwright 纳入追踪集合，再执行 `storageState({ indexedDB: true })` 导出全部 Cookies + `localStorage` + `IndexedDB`。
  4. **恢复校验事务**：不仅校验 JSON 合法性、Cookie 计数与 origin 覆盖率，还必须将导出的 `storageState` **恢复加载进一个全新的隔离临时 Context**，在同样离线条件下核验关键 Cookie 与 origin 存储（`localStorage` / `IndexedDB`）可读一致后，才将 `migration.json` 标记为 `completed`：
     - `completed`：导出与恢复校验均通过，原目录重命名为 `.migrated` 留作短期回滚；
     - `partial`：存在非 Cookie origin 未覆盖或部分存储缺失，记录告警并允许按需重登，**保留旧目录**；
     - `failed`：原子回滚不写残缺快照，绝不标记已迁移、绝不删旧目录。
  5. `removeProfile` 一并清理新目录、旧目录及 `.migrated` 后缀目录。

### 5.4 可续期有界租约、原子容量预留与 LRU 淘汰

修复 [browser.ts:154-162](../plugins/browser/src/browser.ts#L154-L162) 的永久驻留漏洞，同时保护 `sites` 最长 30 分钟验证码等待（[plugins/sites/src/plugin.ts:44,246-260](../plugins/sites/src/plugin.ts#L44)）与 `browser_wait_for_answer`（[tools.ts:158-165](../plugins/browser/src/tools.ts#L158-L165)）：

- **每页租约（Lease）**：
  - 默认可续期租约 = `config.browser.idle_minutes`（10 分钟），每次 `act()` / WS 输入 / 观看帧更新自动续期；
  - 正在执行中的 RPC（`act` / `goto` / 迁移）期间持有 `inFlightPin > 0`，绝不中途回收；
  - 绑定到活跃 Inbox 提问 / `browser_wait_for_answer` / 活跃 Handoff 的页面可显式申请**延长有界租约**（例如最长 35 分钟，到时若仍无响应再释放）。Phase 1 在 `ctx.inbox.add` 中新增可选 `holdBrowserPage?: string` 参数，服务端将页面延长租约直接绑定到生成的 Inbox 问题 ID，在问题作答、忽略、过期或超时时立即释放，并让 `plugins/sites/src/plugin.ts` 的 30 分钟验证码 `ask()` 立即接入。
  - **同时排除空闲与 LRU 淘汰**：持有 `inFlightPin > 0` 或有效延长租约的页面，**既不触发空闲回收，也不得被 `max_contexts` LRU 淘汰**。无 `inFlightPin`、无有效延长租约且超过空闲阈值的 Context，自动持久化 `storageState` 并关闭。
- **原子容量预留（`max_contexts`）**：在 `await browser.newContext(...)` **之前**同步占用容量槽位；若当前活跃 + 预留槽位数已达 `max_contexts`（默认 6），先按 `lastUsedAt` 淘汰最久未用且未持锁/未持延长租约的 Context；仍无空位则返回明确 `ReelixError("busy", ...)`，防止并发创建击穿内存上限。
- **进程退出**：无活跃本地 Context 且无待处理预留时关闭共享 Chromium 主进程。

### 5.5 外部 CDP 边界与 `ctx.browser.isExternal()` 语义修正

- `config.browser.cdp` **仅用于普通浏览（`system:default`）**；插件 profile 与 `ephemeral` OAuth Context 永远强制运行在本地隔离 Chromium 中。
- **`ctx.browser.isExternal()` 精确语义**：返回「**调用该插件的 profile 是否实际运行在外部共享浏览器上**」。在默认 `"builtin"` 引擎下即使主人配置了 `cdp`，插件 profile 仍本地隔离运行，因此固定返回 `false`（直接修复 [scene-browser-search/src/index.ts:78-84](../plugins/examples/scene-browser-search/src/index.ts#L78-L84) 误拒问题）；仅当第三方 `reelix:browser@1` 确实将插件 profile 托管到外部浏览器时才返回 `true`。
- 平台 `/api/browser/status` 另行暴露 `ownerUsesCdp: boolean` 供 UI 提示普通浏览是否连接了主人自己的 Chrome。同步更新 [docs/plugin-guide.md:482](../docs/plugin-guide.md#L482) 与 [docs/plugin-reference.md](plugin-reference.md)。

---

## 6. 实时画面传输与前端 `<BrowserViewport>` / `<BrowserHandoffModal>` UX

### 6.1 `BrowserStreamHub`、统一消息协议与真实背压

经核验 `node_modules/playwright-core/types/protocol.d.ts:15624-15638, 16281-16286, 16543-16575`：CDP `Page.startScreencast` 仅原生支持 **`jpeg` 与 `png`**（不支持原生 WebP），且输出 Base64 数据与 CDP `sessionId`：

- **单 CDP 会话共享**：每个活跃 Tab 最多维护 **1 个 `CDPSession`**（首个观看者接入时开启，最后一名离开 5 秒后自动停止并 `detach`）。
- **传输无关协议（WS 主通道 + SSE/POST 降级共享一套 schema）**：
  - 每位观看者分配唯一 `(viewerId, connGen)`；客户端上行操作附带单调递增 `inputSeq`，确保 HTTP POST 降级时服务端按序串行回放而不乱序。
  - **CDP `Ack` 与观看者信用严格解耦**：服务端收到 `Page.screencastFrame` 后立刻将其解码为原始 `Buffer`（JPEG 默认 `quality=70` / 手机 `quality=65`；或可选 PNG），保存为 `latestFrame`（附递增 `frameSeq`），然后对**每收到的一帧 CDP 帧恰好调用一次 `Page.screencastFrameAck({ sessionId })`**（防止挂死 Chromium 编码管线）。
  - **有界观看者发送缓冲**：每名观看者 `inFlightFrameSeq` 最多 1 帧，且发送前校验 `ws.bufferedAmount <= 512 * 1024`（512 KB）；若该观看者未 ack 或缓冲超限则跳过本次帧（最新帧覆盖旧待发帧，绝不堆积内存，慢移动端永不阻塞快桌面端）。
  - **首帧秒出**：新观看者连接时若有 `latestFrame` 立刻下发；否则调用一次 `Page.captureScreenshot({ format: "jpeg", quality })` 补发首帧，随后无缝接轨 Screencast。
- **下行二进制帧格式（WS 专属，10 字节小端头，严格校验）**：
  - `byte 0`: `msgType = 0x01`
  - `byte 1`: `format`（`1 = image/jpeg`, `2 = image/png`）
  - `bytes 2..3`: `viewportWidth`（`uint16 LE`）
  - `bytes 4..5`: `viewportHeight`（`uint16 LE`）
  - `bytes 6..9`: `frameSeq`（`uint32 LE`）
  - `bytes 10..`: 原始图像字节（零 Base64、零 JSON 包装）
- **下行文本 JSON 控制消息（WS 与 SSE 共用）**：
  - `meta`: `{ type: "meta", tabId, tabs: SafeTabSummary[], url, title, loading, canGoBack, canGoForward, viewport: { width, height, mode: "desktop" | "mobile" | "auto", locked: boolean }, handoffId?, openerTabId?, isPopup? }`（OAuth / `ephemeral` 会话自动脱敏 URL query/fragment，见 §8）
  - `clipboard`: `{ type: "clipboard", text }`（仅当用户主动点击「复制选中文本」时回传）
  - `error` / `closed`
- **上行控制消息（WS 与 `POST /api/browser/tabs/:id/input` 共用）**：
  - 全部包含 `{ viewerId, connGen, inputSeq, ... }`：`ack`、`mouse`（`move`/`down`/`up`/`click`/`dblclick` + `modifiers`）、`wheel`（rAF 合并 `dx/dy`）、`key`、`text`、`nav`（`goto`/`back`/`forward`/`reload`/`stop`）、`tab`（`new`/`switch`/`close`）、`viewport`。
- **完整 SSE 降级对等性**：当 WS 建连失败或 2.5s 未完成握手时，无缝切换至 SSE `GET /api/browser/tabs/:id/stream?viewerId=...&connGen=...`（事件：`meta` / `frame`（Base64 + 尺寸 + `frameSeq`） / `closed`）+ `POST /api/browser/tabs/:id/ack` + `POST /api/browser/tabs/:id/input`（支持全部操作，含弹窗、视口、拖拽、IME）；切换瞬间立即 `abort`/`close` 失败的另一条传输，防止双通道重复投递输入。

### 6.2 WebSocket HTTP Upgrade 鉴权与会话吊销

> [!CAUTION]
> Hono 的 `api.use("/api/*", ...)` 中间件仅拦截 HTTP `fetch`，**不会覆盖 Node `http.Server` 的 `upgrade` 事件**。必须在 [main.ts:153](../packages/server/src/main.ts#L153) 的 **`web.on("upgrade", ...)`** 中调用共享鉴权原语 `packages/server/src/browser/auth.ts`。

在 `packages/server/package.json` 显式声明依赖 `ws`、`@types/ws` 与 `playwright-core`（更新 `package-lock.json`），创建 `WebSocketServer({ noServer: true, maxPayload: 128 * 1024 })`：
1. 路径仅接受 `^/api/browser/tabs/([^/]+)/ws$`，其余直接 `socket.destroy()`。
2. **更严格的浏览器 WS Origin 校验（[RFC 6455 §10.2](https://datatracker.ietf.org/doc/html/rfc6455#section-10.2)）**：HTTP 侧某些客户端可无 Origin，但 WS `upgrade` **强制要求存在 `Origin` 头**且通过 `originAllowed(app, origin, host)`（文档明确说明反代需保留 `Host` 或在 `config.web` 配置规范外部 origin，兼容 TLS 终止与 Tailscale）。
3. 拒绝 `FRAME_DESTINATIONS` 中的 `sec-fetch-dest`（`403`）。
4. `validSession(app, req.headers.cookie)` 校验（`401`），并按 §4.1 调用 **`authorizeTabAccess`**（对 `ephemeral` 读取并校验 `HttpOnly` Cookie **`reelix_browser_grant`**，`403`/`404`）。
5. 单 Tab 最大观看者数（默认 4，超限 `429`）；单连接输入速率上限（120 msg/s）。
6. **长连接会话复验与立即吊销**：每 30 秒心跳（`ping/pong`）并复验 session 有效性；在 `POST /api/logout` 与 `POST /api/password` 时**立刻主动关闭所有关联的 WS 与 SSE 连接**。

### 6.3 前端 `<BrowserViewport>` 完整交互设计

1. **安全帧解码与零重渲染**：
   - WS 设 `binaryType = "arraybuffer"`，用 `DataView`（显式 little-endian）校验 `byteLength >= 10`、`msgType === 1`、合法 `format`（`1|2`）、正整数宽高及单调 `frameSeq`（乱序旧帧丢弃）。
   - **解码并发限制为 1**：同一时间最多 1 个 `createImageBitmap` 在途，期间到达的新帧覆盖待解码槽位，绘制完成后立即调用 **`bitmap.close()`** 防止 GPU 内存泄漏；卸载或重连时同样关闭残留 bitmap。
   - 画面帧全程不进 React state，仅 `meta` 变化触发 UI 更新。
2. **精确坐标映射**：扣除 `<canvas>` `object-contain` 的 letterbox 区域后映射回 `viewportWidth/Height`；黑边外点击直接忽略。
3. **弹窗树（`window.open`）与输入控制权**：
   - 服务端追踪 `context.on("page", ...)` 建立弹窗树（`rootTabId`、`openerTabId`、嵌套弹窗栈）；对于 `page.opener()` 返回 `null` 的场景（`coreBundle.js:24234-24244`），在同一专属 `Context` 且唯一活跃交互会话下按最近创建关联归属并提示切换，绝不错误归属跨会话页。
   - 每名观看者拥有独立观察焦点（`activeTabId`）；若存在多观看者同时操作同一页，通过轻量「控制权租约」（最后显式点击操作者持锁或显示占用提示）避免鼠标互相打架；弹窗关闭自动回切上一级 `openerTabId`。
4. **桌面/中文/移动端完整交互**：
   - **工具栏**：后退、前进、刷新/停止、地址栏（HTTPS 锁 + 加载进度条）、一键粘贴、一键复制当前选中文本（与本地粘贴分离，显式提示）、桌面/移动切换、标签列表/新建/关闭、全屏展开、在 `/browser` 打开。
   - **快捷键映射**：`Ctrl` 及 macOS `Meta` 组合键 `A/C/V/X/Z/Shift+Z` 映射到 Linux Chromium `Control+<key>`。
   - **粘贴**：优先 `navigator.clipboard.readText()`；非 HTTPS / iOS 被拒时就地弹轻量输入框供长按粘贴发送。
   - **中文 IME 去重**：使用聚焦代理 `<textarea>` 监听 `compositionstart/update/end`，仅在 `compositionend` 发送一次最终文本（抑制同帧重复 `keydown`），避免拼音字母乱发或重复提交。
   - **桌面/移动切换与触摸仿真**：经核验 `hasTouch` 是 `BrowserContext` 创建选项（`types.d.ts:11449-11453`），单独 `page.setViewportSize` 不会改变 `hasTouch`。因此一键切换「桌面版（`1280×860`）」/「移动版（`412×820`）」时，同时在 CDP 会话调用 **`Emulation.setTouchEmulationEnabled({ enabled })`**，**无需销毁重建 Context 或丢失已填写表单**。Agent 共享页锁定桌面 `1280×860`，手机端支持手势缩放与平移查看。

---

## 7. 首批调用方接入设计

### 7.1 模型服务商 OAuth 登录（[model-login.ts](../packages/server/src/model-login.ts)、[Providers.tsx](../packages/web/src/components/settings/Providers.tsx)）

1. **登录记录前置状态与单条 Handoff 动态投影**：
   - 保持 `ProviderLogins` 为权威状态源；在尚无 URL/模式的阶段（如 Codex / Radius 启动时的 `select` 选项，见 §4.4）先保留前置 `LoginView`，待首个可操作的 `auth_url` 或 `device_code` 事件到达时再懒创建/激活唯一关联 Handoff 并在 `LoginView` 附带可选 `handoffId`。
   - 依据 §4.4 实测矩阵，将 `model-worker` 推送的 `auth_url`、`device_code`（含 Radius 设备码）、`info`、`select`、`manual_code` 动态投影到同一 Handoff（保留选择项、说明文字、完整验证链接与过期时间）。
   - 内置浏览器模式默认 `ephemeral: true`（遵循 §5.1 tmpfs 检查；非 tmpfs 宿主默认禁用内置按钮并提示原因，仅留外部浏览器模式）、`proxy` 在启动瞬间捕获一次 `config.proxy.models[provider]`（显式 `"none"` 保持直连）、`proxyBypass: "localhost,127.0.0.1,[::1]"`、`viewport: "auto"`、`completion: [{ kind: "signal" }]`。
   - 只要 worker 当前有未关闭的 `manual_code` prompt，**无论是外部模式还是内置模式**都显示手动输入表单（兼容 Anthropic copy-code 等）。
2. **脱敏投影与事件清理**：
   - `recordLogin` 保持脱敏不变（[model-login.ts:191-193,246-255](../packages/server/src/model-login.ts#L191-L193)）；
   - `LoginView` 增加脱敏规则：不将 provider 原始 progress/错误里的 URL、code、token 直接透出或写入日志，且在登录进入终态后**清空内存中的 `events` 与临时链接**；所有单条详情响应加 `Cache-Control: no-store`。
3. **前端 `Providers.tsx`**：
   - 将现有 `auth_url` / `device_code` 区块接入 `<BrowserHandoffPanel>`：远程访问默认高亮内置浏览器，本机访问默认高亮本机浏览器，随时可切换（但仍以实际 provider 能力为准，如 Radius 无 `manual_code` 则始终提示推荐内置浏览器）。
   - 点击内置浏览器弹出 `<BrowserHandoffModal>`（`start-builtin` 获取 `viewGrant`），授权结束立即关闭弹窗、销毁临时 Context，并单独展示 `signIn()` 后续的模型目录刷新状态。

### 7.2 独立 `/browser` 页、Chat `VerificationCard` 与专用 Handoff Inbox 生命周期

- **独立 `/browser`（[BrowserScreen.tsx](../packages/web/src/screens/BrowserScreen.tsx)）**：切到 `/api/browser/tabs` + `<BrowserViewport>`，仅展示授权可见标签（不含 `ephemeral`）。
- **专用 Handoff-backed Inbox 项**（修复 [inbox.ts:79-102,133-157](../packages/core/src/inbox.ts#L79-L102) 的语义冲突）：
  - 现有 `addInbox` 遇重复 `dedupeKey` 会直接返回旧 open 项，且普通回答会把答案写入 SQLite 并塞回 job prompt（[jobs.ts:305-323](../packages/server/src/jobs.ts#L305-L323)）。
  - 新增 `upsertHandoffInbox(app, meta)`：同 `owner` + `dedupeKey` 新建 handoff 时自动 `dismiss` 旧项并只触发一次加急推送；SQLite 仅存脱敏展示信息与 `payload: { handoffId, handoffState, urgent, forPlugin?, modes }`；
  - **服务端拒绝通用回答**：在 [inbox.ts:133-151](../packages/core/src/inbox.ts#L133-L151) 的 `answerInbox()` 中（比照 `pluginProposal` / `strategyPlan` / `proposal`）明确拒绝 handoff 关联条目（返回 `use_handoff` 错误），防止绕过 UI 写入 SQLite 或触发普通 job 恢复（[jobs.ts:305-323](../packages/server/src/jobs.ts#L305-L323)）。Handoff 终态由 `BrowserHandoffManager` 统一结算，并仅向关联 job 传递脱敏状态摘要；
  - [InboxScreen.tsx](../packages/web/src/screens/InboxScreen.tsx) 对含 `handoffId` 的条目**隐藏通用文字/选项输入框**，直接渲染 `<BrowserHandoffPanel>`；
  - 忽略/关闭 Inbox 条目联动取消 Handoff；过期自动更新条目状态；**服务启动时对账**：将上次进程遗留的未终态 handoff Inbox 项批量标记为 `expired`（提示「已过期，请重试」）。
- **Chat `VerificationCard` 生产者与接线**：
  - 在服务端卡片输出端（`agent/tools.ts` / `BrowserHandoffManager`）支持发出 `{ kind: "verification", handoffId, image?, text }`；
  - 同步更新 [packages/web/src/lib/types.ts](../packages/web/src/lib/types.ts)、[packages/web/src/lib/events.tsx](../packages/web/src/lib/events.tsx)、[ChatCard.tsx:73-74](../packages/web/src/components/cards/ChatCard.tsx#L73-L74) 与 [ImageCard.tsx](../packages/web/src/components/cards/ImageCard.tsx)：带 `handoffId` 时主按钮打开 `<BrowserHandoffModal>`（不再走 `tell(code)` 往聊天记录里塞验证码！），无 `handoffId` 时保持既有兼容。

### 7.3 插件 SDK（`prepareCallback` / `handoffStart` / `handoffWait`）与示范插件

1. **SDK 接口（[packages/plugin/src/index.ts](../packages/plugin/src/index.ts) + [context.ts](../packages/server/src/plugins/context.ts)）**：
   ```ts
   browser: {
     // ... 保留既有 isExternal / open / act / close / removeProfile
     prepareCallback(options?: { ttlSeconds?: number }): Promise<{ callbackId: string; callbackUrl: string; expiresAt: string }>;
     handoffStart(request: PluginBrowserHandoffRequest): Promise<{ handoffId: string; inboxId?: string; expiresAt: string }>;
     handoffWait(handoffId: string, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<HandoffWaitResult>;
     handoffComplete(handoffId: string, attemptGen: number): Promise<void>;
     handoffReject(handoffId: string, attemptGen: number, error: string): Promise<void>;
     handoffFail(handoffId: string, attemptGen: number, error: string): Promise<void>;
     handoff(request: PluginBrowserHandoffRequest, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<HandoffResult>; // start + wait 便捷封装（仅返回终态）
   }
   ```
   - **`process` 运行时与验证**：
     - 专用 TypeBox schema 校验全部字段；**显式复制 `new Uint8Array(inbox.image)`**（不经过会丢失类型的 `plain()`，见 [channel.ts:249-280](../packages/server/src/plugins/channel.ts#L249-L280)）；拒绝闭包与非法字段；
     - 服务端强制派生 `owner = "plugin:<id>"` 与 `dedupeKey` 前缀；`presentation === "background"` 时强制检查 `uses.inbox === true`；
     - **解除 `withTimeout` 10 分钟限制**：`handoff` 的 TTL（上限 60 分钟）与常规 RPC `withTimeout()`（[context.ts:149-164](../packages/server/src/plugins/context.ts#L149-L164)）解耦；
     - **作用域绑定**：通过 `handoffStart` 发起的分离式 handoff 仍绑定插件激活的 `scope.signal`——插件停用、重启或 `process` 子进程崩溃退出时，自动取消其未完成 handoff 并释放转交的页面租约；
     - 同步注册 `CONTEXT_CALLS`（上述 7 个新方法均需 `"uses.browser"`，无闭包）并运行 `npm run plugin-reference` 更新 [docs/plugin-reference.md](plugin-reference.md)。

2. **示范插件 1：[plugins/examples/scene-browser-search/src/index.ts](../plugins/examples/scene-browser-search/src/index.ts)**：
   - 依赖 §5.5 修正后的 `ctx.browser.isExternal()`，开启 `cdp` 时也可正常执行隔离上传（**保留上传前二次隔离检查**）。
   - 由于两个引擎在 `Promise.all` 中并行执行（[index.ts:87-117,154-175](../plugins/examples/scene-browser-search/src/index.ts#L87-L117)）且父级 seam 超时仅 **20 秒**（[scene-finder/package.json:29-32](../plugins/scene-finder/package.json#L29-L32)），遇 `needs_verification` 时改调非阻塞 **`ctx.browser.handoffStart(...)`**（传 `transferPage: page` 在 `finally` 之前交出该引擎的页面租约！`presentation: "background"`、按引擎 `dedupeKey: "verification:<engine>"`、仅 `builtin`、`allowManualConfirm: true`），然后立刻返回 `{ status: "needs_verification" }`，**绝不阻塞另一并行引擎**。
   - 明确提示：人工过盾成功仅更新当前 profile Cookie，不保证远端反搜服务后续永不再触发验证。

3. **示范插件 2：[plugins/sites/src/plugin.ts](../plugins/sites/src/plugin.ts)（含宿主界面联动）**：
   - **完整兼容现有流程**：保留 NexusPHP/M-Team 固定步骤、TOTP 自动填码、文本验证码 Inbox 提问与 Agent 接管，且保持通过 `previousVisit` 串行化（[plugin.ts:316-347,405-429,609-635](../plugins/sites/src/plugin.ts#L316-L347)）。
   - **新增手动与兜底交互登录**：
     - 在 [plugins/sites/package.json](../plugins/sites/package.json) 声明 `sites.browser_login` 操作；**通过 `previousVisit` 与自动访问串行化**；在宿主侧 [TrackerSites.tsx](../packages/web/src/components/trackers/TrackerSites.tsx) 与 [plugins/sites/screen/screen.js](../plugins/sites/screen/screen.js) 提供「在浏览器中登录」入口（不破坏现有 `reelix.setup()` 凭证编辑）。
     - 自动步骤与 Agent 接管仍因强验证失败时，发起 `builtin` Handoff（复用该站点 `sites/<origin-profile>`）；**不开放**仅凭外部 `confirm` 就声称已登录的模式，完成后必须由引擎实际执行 `steps.signedIn(p)` 验证通过，才更新 `lastLogin` 与刷新统计。对于缺少 `steps.signedIn()` 的引擎（如 `other`），显式返回不支持自动校验提示，**绝不**伪记登录成功。
     - `sites.remove` 与待清理队列**先取消该站点未完成的 handoff，再等待 `visiting` 结束并执行 `removeProfile`**（避免等待 handoff 期间 `visiting === true` 造成死锁拒绝删除）。

---

## 8. 安全威胁模型与硬不变量（Security Invariants）

| # | 威胁 / 风险 | 硬不变量与防护措施 |
| --- | --- | --- |
| 1 | **配置越权（Agent 修改浏览器引擎/CDP）** | 顶层 `browser` 加入 `OWNER_SETTINGS`（[config.ts:564](../packages/core/src/config.ts#L564)），点分路径与整对象替换均需主人审批；`cdp` 与可执行路径严格校验并脱敏 |
| 2 | **跨 Tab / Ephemeral OAuth 窥视与劫持** | 唯一 `authorizeTabAccess` 矩阵 + 短期随机 `viewGrant`（绑定 `sessionCookieHash` + `handoffId` + 弹窗树）；`ephemeral` 不入 `/tabs`、不可被 Agent/插件访问；终态/注销/改密立即吊销并清帧 |
| 3 | **CSWSH 与 WS Upgrade 鉴权旁路** | `web.on("upgrade")` 强制存在且合法 `Origin`（RFC 6455 §10.2）、拒绝 iframe、校验 session cookie 与 `viewGrant`；注销/改密立即踢断所有活跃 WS/SSE；fallback 端点执行同等鉴权 |
| 4 | **磁盘残留与跨 OS 用户泄密** | Ephemeral OAuth 经运行时 tmpfs 校验、`acceptDownloads: false`、禁转储/录制、启动清理孤儿目录；非 tmpfs 默认禁用内置 OAuth；持久 `<data>/browser/` 权限 `0o700`、`storageState.json` 权限 `0o600` 原子写入 + `fsync` 目录 |
| 5 | **Secret 跨域/竞争注入** | 命名 secret 仅在平台内部解析；执行 `fill`/`upload` 前加**页面级独占动作锁**（暂停并发人工输入与弹窗切换），原子核验**目标 frame/document 真实 origin**，导航/卸载/控制权变更立刻中止 |
| 6 | **URL 协议与回调重放** | 初始 URL 与 `nav.goto` 仅允许 `http:`/`https:`；免会话 `GET /api/browser/handoffs/:id/callback` 强制校验 `nonce`（`timingSafeEqual`）+ `attemptGen` + 单次消费 + TTL + `no-store` + `default-src 'none'` |
| 7 | **敏感数据泄漏进账本 / 日志 / SSE / SQLite** | 使用独立白名单 DTO（`HandoffSummary` / `HandoffDetail` / `StreamMeta`）；OAuth URL/query/code/token/`manual_input(secret:true)`/`finalUrl` 不入账本、SQLite、日志或 `/api/events`；登录终态清空内存事件 |
| 8 | **代理误绕过 / 认证 SOCKS5 静默直连** | OAuth 锁定启动时刻的 `modelProxy` 且仅 bypass `localhost,127.0.0.1,[::1]`；认证 SOCKS5 显式报错拒绝 |
| 9 | **NAS DoS 与内存泄漏** | 原子预留 `max_contexts`（默认 6）、单 Tab 最大观看者（默认 4）、WS 包上限 128 KB + 限速 + `bufferedAmount <= 512 KB`、客户端单帧解码与 `bitmap.close()`、TTL 与单插件 3 个并发 handoff 上限、可续期有界租约 |
| 10 | **`process` 插件沙箱逃逸** | TypeBox 强校验、显式拷贝二进制图、禁闭包、服务端派生 `owner`、插件退出/崩溃自动取消分离式 handoff 并释放租约 |

---

## 9. 分阶段实施路线图与验收测试矩阵

### 9.1 分阶段实施计划（含完整文件清单）

| 阶段 | 核心交付 | 涉及文件 |
| --- | --- | --- |
| **Phase 1：平台内核、授权、迁移与测试基座** | 迁入 `chromium.ts`、`actions.ts`（含独占文档级 origin 锁）；实现 `auth.ts`、`proxy.ts`、`ephemeral-launcher.ts`、`migration.ts`、`service.ts`（共享 Chromium、tmpfs 启动器子进程与非 tmpfs 门禁、隔离拷贝+离线+恢复校验迁移事务、管理器级锁、可续期租约与 `holdBrowserPage`、原子容量预留、权威 provider 解析与句柄代次、`isExternal()` 修复）；顶层 `config.browser` + `config.web.public_url` + **`OWNER_SETTINGS`** + 原始 YAML 存在性迁移 + 核心 `REELIX_CHROMIUM` + `proxy.services` 注册 `"browser"`；拆分公开 `BrowserGrant` 与 `InternalBrowserGrant`；`main.ts` 先于 `pluginManager.start()` 注册完整 `ProviderOwner`；`AgentBrowserCapability` 注入与 `plugins/browser` 瘦身（保留旧 4 条 HTTP 路由与 `chromium.ts` 再导出）；`sites` 验证码 `ask()` 绑定 `holdBrowserPage`；**同步更新全部兼容夹具与引用校验** | `packages/server/package.json`, `package-lock.json`, `packages/core/src/{config,container}.ts`, `packages/core/src/ops/media.ts`, `packages/plugin/src/index.ts`, `packages/server/src/browser/{chromium,auth,proxy,ephemeral-launcher,migration,actions,service}.ts`, `packages/server/src/{main,http,jobs}.ts`, `packages/server/src/agent/host.ts`, `packages/server/src/plugins/{pi,manager,context}.ts`, `plugins/browser/**`, `plugins/sites/src/plugin.ts`, `plugins/sites/test/{sites,mteam-search,strategy}.test.ts`, `packages/plugin-testing/src/index.ts`, `packages/plugin-testing/test/reference.test.ts`, `packages/server/test/{browser-service,scene-media,isolation}.test.ts`, `packages/server/test/{ui-live,ui}.e2e.ts` |
| **Phase 2：WS 二进制流、SSE 对等降级与 `<BrowserViewport>`** | 显式安装声明 `ws`、`@types/ws`；实现 `stream.ts`（单 CDP 共享、10B LE 头、CDP/Viewer 解耦背压、`bufferedAmount` 上限、首帧补发、弹窗树、SSE/POST 对等降级）与 `routes.ts`（`/api/browser/*` + `web.on("upgrade")` 严格鉴权 + 注销/改密踢断）；构建 `<BrowserViewport>` 并升级 `/browser` | `packages/server/src/browser/{stream,routes}.ts`, `packages/server/src/{http,main}.ts`, `packages/web/src/components/browser/BrowserViewport.tsx`, `packages/web/src/screens/BrowserScreen.tsx`, `packages/web/src/lib/{api,types}.ts`, `packages/web/src/locales/{en,zh,fr,ru}/activity.json` |
| **Phase 3：Handoff 核心、模型 OAuth 与 Inbox/Chat** | 实现 `handoff.ts`（完整状态机、`attemptGen`、`start-external`、候选校验循环、窄域 `/callback`、启动对账）；`upsertHandoffInbox` + `ChatCard` 生产与接线；接入 `model-login.ts`（`pi-ai` 全服务商矩阵、`1455` 端口串行化、三阶段分离、脱敏投影）与 `Providers.tsx`；构建 `<BrowserHandoffPanel>` & `<BrowserHandoffModal>`；升级 `VerificationCard` 与 `InboxScreen` | `packages/server/src/browser/{handoff,routes}.ts`, `packages/core/src/inbox.ts`, `packages/server/src/{http,model-login,model-proxy}.ts`, `packages/server/src/agent/tools.ts`, `packages/web/src/components/browser/{BrowserHandoffPanel,BrowserHandoffModal}.tsx`, `packages/web/src/components/settings/Providers.tsx`, `packages/web/src/components/cards/{ChatCard,ImageCard}.tsx`, `packages/web/src/screens/InboxScreen.tsx`, `packages/web/src/lib/{types,events}.tsx`, 4 语言 locale |
| **Phase 4：插件 SDK 与示范插件、文档同步** | 在 `@reelix/plugin` 与 `context.ts` 暴露 `prepareCallback` / `handoffStart` / `handoffWait` / `handoff`；运行 `npm run plugin-reference`；接入 `scene-browser-search`（非阻塞 `handoffStart` + `transferPage`）与 `sites`（`sites.browser_login`、`TrackerSites.tsx`、`screen.js`、引擎校验）；更新文档 | `packages/plugin/src/index.ts`, `packages/server/src/plugins/context.ts`, `docs/{plugin-reference,plugin-guide,settings,deployment,sites,plugins,models}.md`, `plugins/examples/scene-browser-search/**`, `plugins/sites/{package.json,src/**,screen/screen.js}`, `packages/web/src/components/trackers/TrackerSites.tsx` |

### 9.2 验收测试矩阵

| 类别 | 关键验证用例 |
| --- | --- |
| **配置与权限（P0/P1）** | `config.set` 点分路径与整对象替换 `browser` 均要求主人审批；原始 YAML 显式 `headed: false` / `cdp: ""` 不被旧 `plugins.browser.*` 覆盖；关闭 `plugins/browser` 后 `sites` / `model.login` / `/browser` 全部正常；`ephemeral` OAuth tab 不可见于 `/tabs`，缺失或错误 `viewGrant` 无法连接 WS/SSE/POST；注销与改密立刻踢断长连接 |
| **隔离、迁移与租约** | 共享 Chromium 多 Context 隔离；认证 SOCKS5 明确拒绝；HTTP 代理账号密码拆分正常；tmpfs 检测与非 tmpfs 默认拦截内置 OAuth；旧目录离线拦截迁移（`Local Storage` + `IndexedDB` + `HttpOnly` Cookie 覆盖率、`partial`/`failed` 不删旧目录、`browser-profile` 在目标已存在时仍可识别）；`sites` 30 分钟等待不被 10 分钟空闲回收误杀；并发新建严格受 `max_contexts` 原子槽位限制；`removeProfile` 取消挂起保存并防回写 |
| **秘密注入与 `isExternal()`** | secret `fill`/`upload` 过程中触发页面跳转/popup 切换立即中止不泄漏；`cdp` 开启时 `ctx.browser.isExternal()` 对插件 profile 返回 `false`；`scene-browser-search` 在 `cdp` 开启时正常运行 |
| **流协议与回退** | 多观看者共享单 CDP 会话；慢客户端（`bufferedAmount` 超限）不阻塞快客户端且 CDP 帧恰好 ack 一次；静态页首帧秒出；WS 被阻断自动切 SSE+POST（输入按 `inputSeq` 保序、旧通道彻底断开）；`DataView` 非法帧丢弃；`createImageBitmap` 单并发且 `.close()` |
| **OAuth 全矩阵（Mock）** | Anthropic（browser + copy-code）、ChatGPT（`1455` 并发串行化）、Codex（device + 无回调服务）、Google AI Ultra（完整 URL 手动）、Radius（无 manual_code）、OpenRouter（动态路径失败不可重试）；中途切换模式（含 `starting_builtin` 期间切换）不乱序不泄露旧 tab；`withdraw` 与凭证交换失败正确区分；`window.open` 弹窗跟随与回切 |
| **插件 SDK & 端到端** | `in-process` 与 `process` 下 `prepareCallback`（错误 `nonce` 403、单次消费、免 Cookie、严格 CSP）、`handoffStart(transferPage)`、`handoffWait`、`Uint8Array` 截图透传、插件停止自动取消；`sites` 既有测试全绿且 `browser_login` 经 `steps.signedIn` 验证；Chromium/WebKit 在 1440×900 与 360×800（Marquee/Paper）无横向溢出，验证桌面/移动切换含触摸仿真、滑块拖拽、IME 去重、粘贴弹窗 |

---

## 10. 审查修订记录（Astra 6.3 Review Resolutions）

基于两轮只读架构审查，全部关键发现已在本版定稿中收敛：

1. **第 1 轮（32 项发现）**：[Design review: Platform Browser & Handoff (Astra 6.3)](t3-thread://v2/a05148ac-3b0f-4782-8c7e-c055a9e62d77/thread:delegated-task:command%3Amcp%3A20bcbd05-6b06-40fa-9c85-5604f0c27294%3Adelegate-task%3Abrowser-design-review1-astra)

| 级别 | 数量 | 关键发现与对应修订章节 |
| --- | --- | --- |
| **P0** | 4 | P0.1 `OWNER_SETTINGS` 保护 → §3.3、§8、§9；P0.2 `authorizeTabAccess` 与 `viewGrant` → §4.1、§6.2、§8；P0.3 tmpfs Zero-Disk 与非 tmpfs 门禁 → §1、§5.1、§8；P0.4 离线路由拦截迁移事务 → §5.3、§9 |
| **P1** | 12 | P1.1 权威解析器与句柄代次 → §3.2；P1.2 `AgentBrowserCapability` → §3.4；P1.3 文档级独占 origin 锁 → §8；P1.4 完整状态机/`start-external`/`attemptGen`/重试循环 → §4.2–§4.5；P1.5 `pi-ai` 全服务商矩阵 → §4.4、§7.1；P1.6 `withdraw`/交换/刷新分离与 `1455` 串行 → §4.4、§7.1；P1.7 `prepareCallback` 与窄域 `/callback` → §4.4、§7.3；P1.8 可续期有界租约与原子容量 → §5.4；P1.9 规范 Profile 布局与管理器级锁 → §5.2；P1.10 非阻塞 `handoffStart`+`transferPage` → §7.3；P1.11 专用 Handoff Inbox/Chat 卡生命周期 → §7.2；P1.12 CDP JPEG/PNG、解耦 Ack、`bufferedAmount` 与 SSE 对等协议 → §6.1 |
| **P2** | 9 | P2.1 代理优先级与 URL 拆解 → §5.1；P2.2 原始 YAML 迁移与 core `REELIX_CHROMIUM` → §3.3；P2.3 `process` IPC 校验/拷贝/作用域 → §7.3；P2.4 共享鉴权/强制 WS Origin/注销踢断 → §6.2；P2.5 白名单脱敏 DTO → §4.2、§7.1；P2.6 `storageState` 边界与具体脏检测 → §5.3；P2.7 弹窗树、CDP 触摸仿真与帧校验 → §6.3；P2.8 `sites` 宿主 UI 与引擎核验 → §7.3；P2.9 Phase 1 测试脚手架与兼容保留 → §3.5、§9.1 |
| **P3** | 7 | 修正 `ImageCard.tsx:57`、`Providers.tsx:315-373`、`browser/index.ts:44`、`tools.ts:54,61,82,88,103` 引用；移除多余 `per-context` 占位符；补充 `ws`/`@types/ws`/`playwright-core` 显式依赖；补全 §9.1 文件清单 |

2. **第 2 轮复核（13 项合约细化）**：[Design re-review #2: Platform Browser & Handoff (Astra 6.3)](t3-thread://v2/a05148ac-3b0f-4782-8c7e-c055a9e62d77/thread:delegated-task:command%3Amcp%3A020a5d21-b1e5-4c51-8612-c61879ae6cab%3Adelegate-task%3Abrowser-design-review2-astra)

| 级别 | 发现 | 对应修订章节 |
| --- | --- | --- |
| **P0** | P0.2 禁插件访问模型 OAuth 临时上下文、`HttpOnly` `reelix_browser_grant` Cookie 承载与轮换吊销；P0.3 专用启动器子进程在导入 Playwright 前固定 tmpfs `TMPDIR` 与 `artifactsDir`；P0.4 隔离拷贝 + `offline: true` + `serviceWorkers: "block"` + 新建隔离 Context 恢复校验 | §4.1、§4.5、§5.1、§5.3、§6.2 |
| **P1** | P1.1 配置切换仅影响新 `open()`（仅 provider 停止失效旧代次）；P1.2 拆分公开 `BrowserGrant` 与 `InternalBrowserGrant` 移除 `.secret()`；P1.4 `HandoffWaitResult` candidate 分支、`handoffComplete`/`Reject`/`Fail` 注册 `CONTEXT_CALLS`、补齐启动失败/切换/信号直达与不可逆取消优先级；P1.5 pre-URL `select` 状态与 Radius `device_code`；P1.7 `callbackId` 必填且绑定单次 `attemptGen` + `web.public_url`；P1.8 Phase 1 `holdBrowserPage` 绑定验证码等待并排除空闲与 LRU 淘汰；P1.11 `answerInbox()` 服务端拒绝 handoff 条目 | §3.2–§3.4、§4.2–§4.4、§5.4、§7.1–§7.3、§9.1 |
| **P2** | P2.1 显式 `"none"` 保持直连、复用 bare `pluginId` 代理键、独立注册 `"browser"` 到 `proxy.services`；P2.8 `sites.browser_login` 走 `previousVisit`、`sites.remove` 先取消 handoff 再等清理、显式处理无 `steps.signedIn()` 引擎；P2.9 补齐 `sites.test.ts`/`mteam-search.test.ts`/`strategy.test.ts`/`plugin-testing`/`scene-media.test.ts`/`ui*.e2e.ts` 与 `chromium.ts` 再导出 | §3.3、§3.5、§5.1、§7.3、§9.1 |

**仍保留的部署默认策略说明**：对于非官方容器（无内存级 tmpfs）的自托管部署，本文档已采纳 Astra 推荐的保守安全默认——内置临时 OAuth 自动降级为仅外部浏览器授权，主人如需强制开启可显式设置 `browser.allow_disk_ephemeral_oauth: true`。
