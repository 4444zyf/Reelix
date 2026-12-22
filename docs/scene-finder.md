# 截图识剧（Scene Finder）：调研与全阶段设计文档

日期：2026-12-22
状态：Phase 1～3 已实现，已按 Astra 6.3 代码复核修订（含严格 `external_search: false` 零外发、`subtitle.match_lines` 适配、`tx.json` 崩溃恢复、多图检索与独立页完善）

相关文档：[plugins.md](plugins.md)、[plugin-guide.md](plugin-guide.md)、[plugin-pages.md](plugin-pages.md)、[models.md](models.md)、[watch-along.md](watch-along.md)、[subtitle-translation.md](subtitle-translation.md)、[sites.md](sites.md)、[2026-11-17-reelix-design.md](2026-11-17-reelix-design.md)。

---

## 1. 设计决策总览（Agreed Decisions）

以下 12 项核心决策已于 2026-12-22 确认，并已按 Astra 6.3 复核结果完成工程收敛，作为 Phase 1～3 的单一事实来源：

| # | 维度 | 已确认决策 | 关键工程约束 |
| --- | --- | --- | --- |
| 1 | 入口形态与导航 | **Web Chat + Telegram + Plugins 下的独立插件页** | 独立页（Phase 2）声明 `screen`（`kit: 1`），**不设** `place: "main"`，留在 Plugins 分组下 |
| 2 | 架构范式 | **混合 Skill 驱动（原子工具 + 核心 Skill + 共享记忆）** | 聊天/Telegram 由 Agent 遵循只读 `SKILL.md` 自主编排并亲眼复核回传帧；Phase 2 独立页 `identify` 作为工作台编排器复用同一套确定性模块、记忆与策略规则 |
| 3 | 工具拆分粒度 | **3 个插件 Typed Tools + 1 个核心只读台词工具 + 现有核心工具** | 严格对齐 [manifest.ts:68](../packages/server/src/plugins/manifest.ts#L68) 与 [manifest.ts:331](../packages/server/src/plugins/manifest.ts#L331) 的 `MAX_TYPED_TOOLS = 3`：`scene-finder_prepare`、`scene-finder_search`、`scene-finder_memory` + Core `subtitle_match_lines` + 辅助 Operations |
| 4 | 多图能力 | **核心协议原生支持 1～4 张图联合识别（含 Phase 1 Telegram 相册聚合）** | Web Chat 多图粘贴/拖拽与 Telegram `media_group_id` 相册均在 **Phase 1** 聚合为同一批 1～4 张托管附件；工具回传支持 `frame`/`frames`（最多 4 张）供模型视觉复核 |
| 5 | 动作闭环 | **全闭环** | 识别历史 + 库内直达播放（精确到季/集）+ 打开站内作品页（`/library/:titleId`）+ 一键带上下文转聊天（不覆盖未发送草稿）+ 独立页“记忆与进化”管理视图 |
| 6 | 拍屏人工纠偏 | **独立页支持手动拖拽 4 角点 / 矩形框 / 镜像开关重跑** | 自动优先，裁偏时人工救场；人工修正自动沉淀为 L2 反馈与来源预处理模板 |
| 7 | 真人“几分几秒”字幕定位 | **本地媒体库优先 + Phase 2 库外自动限量拉取 1～2 份在线字幕包** | 经核心只读操作 `subtitle.match_lines`（Phase 1 本地分支、Phase 2 在线只读分支）执行，绝不触碰 `/media`、不写豆瓣关联 |
| 8 | 视觉模型路由与计费 | **聊天视觉选型在 `host.ts`（Phase 1）；插件 `ctx.model.complete(images)` 在 Phase 2** | 聊天收到图片且首选为纯文本模型时自动切到 `chat` 链首个视觉模型（保留原配置）；Phase 2 独立页才引入 `uses.model: { roles: ["chat", "background"], unmetered: true }`，避免死代码 |
| 9 | 隐私语义与默认引擎 | **诚实可验证的 `external_search: boolean` 开关；严禁静默上传公网图床** | 替代易误导的 `local_only`：关闭时保证**插件零外发**（不调用反搜 API、在线字幕、第三方 provider 或预览下载），同时**明示云端聊天模型与 Telegram 渠道传输不受插件控制**；端到端纯本地需在 Web 端配合本地视觉模型。零 Key 开箱可用（`trace.moe` + `AnimeTrace` + 本地字幕） |
| 10 | 聊天自动触发 | **意图判断** | 问“什么剧/哪一集/几分几秒”或仅发影视截图无文字时自动触发；报错/设置/账单等非影视图不误触发（无视觉模型且仅发图时先询问确认，避免误传私图） |
| 11 | 记忆与自进化自治等级 | **分级自治 + 宿主强制 L3 权限门禁** | L1 历史（SHA-256 + 64-bit dHash 召回）与 L2 引擎胜率自动更新；主人纠错/手动改框自动入 L2 纠错簿与来源模板；L3 `playbook.md` 变更走 **`admin`（宿主原生 `OWN_SETUP`）或 `destructive`（`playbook_apply` + `preview()` 内容哈希绑定）**，Agent 与 iframe 均无法越权直写；`agent.prompt@1` 仅注入 ≤ 350 字短触发提示 |
| 12 | 运行模式与 Phase 3 扩展 | **宿主托管 `ctx.media`（兼容 `in-process` 与 `process`）+ Phase 3 Seam / 离线映射 / 独立实验扩展** | 附件读取、FFmpeg 变换、dHash 与专属产物目录由 `ctx.media` 托管（解决 [manager.ts:695](../packages/server/src/plugins/manager.ts#L695) 允许主人切到 `process` 模式的矛盾）；Phase 3 开放联合 Schema 的 `scene-finder:provider@1`、缓存 AniList→TMDB 映射表、并将浏览器反搜（百度/Yandex）作为默认关闭的独立实验扩展 |

---

## 2. 技术调研摘要（已核验结论）

### 2.1 动漫帧级 / 角色级引擎

| 服务 | 能力与输出 | 接入方式 | 配额 / 成本 / 实测坑点 | 适用位置 |
| --- | --- | --- | --- | --- |
| **`trace.moe`** | 动漫精确到剧集与秒数（`anilist`、`episode`、`episode_start/end`、`from`/`to`、`similarity`、`image`/`video` 预览） | 官方 REST API：`POST https://api.trace.moe/search?anilistInfo&cutBorders`（直传二进制或 `multipart/form-data`，无需公网图床）；`GET /me` 查配额 | 匿名免 Key 免费；**滚动 24 小时配额口径**（并发 1），超限或并发冲突可能返回 **HTTP 402** 或 429；可选 `x-trace-key` 赞助提额；**预览 URL 约 300 秒失效**，必须即时下载至本地短期产物目录，严禁长期缓存签名 URL；`episode` 可能为 `null` | **动漫首选、零配置可用**；仅覆盖日本动漫，怕裁剪、畸变、镜像与强滤镜 |
| **`AnimeTrace`** | 识别动漫/Galgame 角色、边界框与作品来源 | 公共 API：`POST https://api.animetrace.com/v1/search`（`multipart/form-data`，支持 `file` / `base64` / `url`）；动态拉取 `GET /v1/model/list` | 社区免费接口（无固定公开硬额度，需共享缓存与退避）；**必须过滤 `enabled === true`**，不可写死模型名 | **不提供时间戳**；补齐局部人脸与大幅裁剪图 |
| **`SauceNAO`** | 多库反搜：动漫（AniDB）、海报、插画、少量影视 | 官方 API：`POST https://saucenao.com/search.php`（`multipart/form-data`，`output_type=2` JSON） | 免费注册 Key：4 次/30 秒、200 次/24 小时；索引 `db=21`（Anime/AniDB）、`22`（H-Anime）、`23`（Movies）、`24`（Shows）、`999`（All） | 真人影视覆盖稀疏，主要用于动漫/海报兜底（Phase 2） |
| `ascii2d` / `IQDB` | 二次元插画与番剧图反搜 | 无官方 API | Cloudflare/反爬与 IP 封禁严 | **不建议接入** |
| `ImgOps` | 反搜网址聚合跳转页 | 无搜索 API | 仅前端跳转 | **不作为后端数据源** |

**`trace.moe` 补充工程约束：**

- **底层原理**：MPEG-7 **ColorLayout**（8×8 网格 33 维色块特征）+ **LIRE / LireSolr（Apache Solr）** 分片索引，强依赖完整画幅比例（如 16:9）。
- **`cutBorders`**：默认 `cutBorders=1` 自动裁黑边；`cutBorders=2` 会双测原图与裁边图，可能消耗 **2 次额度**，仅作必要回退。
- **共享并发队列**：对同一 `trace.moe` 端点的并发请求通过插件内单并发队列串行化，并记录冷却窗口（`402` / `429` 分类统计，不无条件重试）。
- **相似度阈值**：`similarity ≥ 0.90` 通常高置信；`0.85 ~ 0.90` 属临界区，需将即时拉取的预览帧回传模型比对；`< 0.85` 误报率高。
- **跨库 ID 映射**：`trace.moe` 返回 AniList ID（按单季/单部拆分），Reelix 主键是 TMDB（剧集按系列聚合多季）。**Phase 1** 在无可靠跨库映射表时，若 `title.find` 与只读 `anime.resolve` 不能唯一确定 TMDB 季/集，则诚实返回作品与 **AniList 集号**，绝不伪造 TMDB 季号；**Phase 3** 引入离线缓存映射表（`Fribb/anime-lists` / `PlexAniBridge-Mappings`）实现精确季/集换算。

### 2.2 真人电影 / 剧集视觉反搜引擎与商业服务

| 服务 | 能力与特点 | 传图方式与实测约束 | 免费额度 / 定价 | 结论 |
| --- | --- | --- | --- | --- |
| **Bing Visual Search API** | 原微软视觉搜索接口 | — | — | **已于 2025-08-11 正式停服退役，不可选用** |
| **Google Cloud Vision (`WEB_DETECTION`)** | 返回 `webEntities`、`bestGuessLabels`、`pagesWithMatchingImages`（常命中 IMDb、豆瓣、Wiki、Fancaps、Film-Grab、Shot.cafe 等）、`visuallySimilarImages` | 官方 REST API：`POST https://vision.googleapis.com/v1/images:annotate`，**支持 Base64 内联传图，无需公网 URL** | **每月前 1,000 次免费**，超出 $3.50 / 1,000 次 | **Phase 2 真人反搜首选**（隐私好、稳定、近零成本） |
| **SerpApi — `google_lens`** | 强于演员人脸、主流剧照、画面文字与 Knowledge Graph | 两步本地传图：`POST https://serpapi.com/image` 换 `image_id`（**硬上限 500 KB、有效期 10 分钟**，需专用压缩阶梯压至 ≤ 480 KB JPEG），再查 `engine=google_lens` | 免费 250 次/月；Starter $25 / 1,000 次 | **Phase 2 可选增强**（免公网图床） |
| **SearchApi — Google Lens** | 低延迟 SERP 接口 | 需按平台要求提供图片 | 免费试用 100 次；Developer $40 / 10,000 次 | 可作高用量备选 |
| **SerpApi — `yandex_images`** | 擅长构图/色调/冷门影片及非英语剧照匹配 | 需传入公开可访问的 `url` | 同 SerpApi 套餐 | **默认不启用**，严禁静默上传第三方公开图床 |
| **百度识图 (`graph.baidu.com`)** | 国产剧、港台剧、中文短视频截图识别强 | 无免费公开 API；网页端强 WAF/Cookie 校验 | — | 仅作 **Phase 3 默认关闭的独立实验扩展** |
| **`ShotDeck` / `Film-Grab` / `Shot.cafe` / `Fancaps` / `Movie-Screencaps`** | 电影/剧集高画质剧照库 | 无公开以图搜图 API | 浏览或订阅制 | 不直接接入；经 Google 索引被反搜间接命中 |
| **`whatmovieisthis.com` / `Fimo` / `VidScio`** | 面向 C 端的多模态 AI 识剧产品 | 无开放免费开发者 API | — | Reelix 自身已接入多模态模型，无需套壳 |
| **Hive Media Search** | 企业级版权视频指纹，返回季/集与秒级时间 | 商业 B2B API | 昂贵 | 不适合个人自托管默认接入 |

### 2.3 台词 / 字幕反查精确时间戳

| 网站 / 服务 | 语言与覆盖 | API 情况 | 结论 |
| --- | --- | --- | --- |
| **`find-scene.com`** | 英文电影/剧集，支持台词与场景描述检索，返回帧级时间码 | 提供 REST API（积分制：20 免费试用，一次性 $5/25 积分起，月付 $5/50 积分起）；**POST 使用 JSON `_token`，部分提取操作为异步轮询，非幂等付费请求禁止无条件重试** | Phase 2 可选付费引擎（填 Key 启用） |
| **`QuoDB` / `Subzin` / `Yarn` / `PlayPhrase.me`** | 英文影视台词与切片 | 无官方公开 API（PlayPhrase 政策明文禁止 API 调用） | 不接入 |
| **`33台词` / `找台词`** | 中文影视台词，精确到集与秒 | 无公开免费开发者 API | 不接入（Phase 3 可经 Seam 由第三方扩展接入） |
| **`dialogue.moe`** | 动漫中文字幕检索 | 开源自建，无稳定公共 API | 动漫已有 `trace.moe`，暂不接入 |
| **OpenSubtitles REST API** | 海量多语言字幕文件 | 仅支持按片名/ID/视频哈希搜字幕文件，**不支持按台词全文检索** | 用于“锁定候选作品后下载字幕包”，不可反查未知剧集 |

### 2.4 本地自建视频帧索引（非目标）

使用 `ffmpeg` 抽帧 + CLIP/SigLIP 向量建库仅覆盖用户本地已有片库，无法识别未知新剧且 NAS 算力/存储开销过大，列为非目标。需要时 Phase 3 可通过 `scene-finder:provider@1` Seam 由可选扩展插件实现。

---

## 3. 流程 Skill 化、原子工具与双入口边界

### 3.1 为什么采用“核心 Skill + 原子工具”

契合 Reelix 核心原则 **"Your judgement replaces rule systems"**。聊天 Agent 本身是多模态模型，配合工具返回 `frame`/`frames` 的原生能力（[tools.ts:189](../packages/server/src/agent/tools.ts#L189)），能够亲眼复核预处理图是否裁偏以及 `trace.moe` 预览帧是否一致，省去黑盒套娃调模型并具备临场应变能力。

同时明确**双入口能力差异**：
- **聊天 / Telegram Agent**：可自主多轮调用工具、亲眼复核预处理图与预览帧（Skill 约定若 Typed Tools 被主人关闭，改用 `reelix` 命令调用同名操作）。
- **独立插件页工作台编排器（Phase 2 `scene-finder.identify`）**：单次最多 2 次视觉模型调用（诊断 1 次 + 临界复核 1 次），不承诺等同于聊天多轮自由循环；但与聊天**共享同一套确定性模块**：隐私开关、配额队列、证据融合、置信度分级、结果校验与三层记忆。

### 3.2 工具与 Operation 拆分矩阵（修正 Core 工具名与读写语义）

**已核验的现有 Core 可用入口：**
- Typed Tools：`title_find`、`title_play`、`show`
- **非 Typed Tool，必须经通用 `reelix(command=...)` 调用**：
  - `title.season`（[media.ts:227](../packages/core/src/ops/media.ts#L227)，`read`）
  - `anime.resolve`（[anime.ts:137](../packages/core/src/anime.ts#L137)，`read`——解析已有映射或按 TMDB 集数推算）
- **常规识剧严禁调用 `anime.map`**：[anime.ts:124](../packages/core/src/anime.ts#L124) 是 `write` 操作，会访问多个季的 TMDB 数据并删除重写自动映射，且不接收 AniList ID。仅将其作为独立维护命令。

**新增工具与 Operations：**

| 名称 | 归属 | 暴露形式 | Effect | 职责与边界 |
| --- | --- | --- | --- | --- |
| **`scene-finder_prepare`** | 插件 | Typed Tool #1 | `read` | 接收 `attachmentIds`（或已生成 `artifactId`），经 `ctx.media` 在规范直立画布上执行确定性变换并计算 `originalDhash` / `processedDhash`；创建/更新受控 `runId` 状态（硬限制单 `runId` 最多 3 次预处理：初跑 1 次 + 微调 2 次）；回传 `frame`/`frames` 供模型检查 |
| **`scene-finder_search`** | 插件 | Typed Tool #2 | `read` | 接收 `runId` + `artifactIds`（或由宿主检查的临时附件）+ `engines`（指定或 `"auto"`）+ 可选 OCR 台词；受 `external_search` 硬门禁与并发队列保护；即时拉取 `trace.moe` 预览帧到本地短期产物目录，回传 `frame`/`frames` 供模型比对；将各引擎真实结果与耗时写入服务端 `runId` 状态 |
| **`scene-finder_memory`** | 插件 | Typed Tool #3 | `write` | `action`: `"recall"`（接收可信 `attachmentIds` 或 `runId`，**自动内部调用 `ctx.media.dhash` 消除循环依赖**；实时返回最新已批准的 `playbook.md`、近似历史、L2 纠错与胜率）\| `"record"`（只收 `runId` 与模型判断，哈希/缩略图/引擎统计全部由服务端从 `runId` 组装）\| `"feedback"`（L2 纠错/确认/模板）\| `"propose_rule"`（只写待审提案，**不能**生效）\| `"stats"`。**配严格 `recordInput`/`recordOutput` 白名单**，不将 OCR 台词/路径/纠错原文留在系统账本 |
| **`subtitle_match_lines`** | Core | Core Typed Tool | `read` | 只读台词时间轴匹配：Phase 1 本地库（外挂 `isSidecarOf` 优先 + 延迟内嵌轨 + 硬预算）；Phase 2 增加可选无写库副作用的在线只读分支（最多 1～3 份包） |
| `scene-finder.history` / `history_get` / `memory_list` / `proposals_list` / `playbook_get` / `status` | 插件 | 非 Typed Op | `read` | 纯只读查询（避免在账本产生冗余写入，供独立页与 CLI 使用） |
| `scene-finder.history_delete` / `cache_clear` / `stats_reset` / `memory_upsert` / `memory_delete` / `test` | 插件 | 非 Typed Op | `write` | 记忆/缓存维护与连通性测试（`test` 严格受 `external_search` 约束；`memory_upsert`/`delete` 供 Phase 2 独立页编辑 L2 纠错簿与模板） |
| **`scene-finder.playbook_apply`** | 插件 | 非 Typed Op | **`destructive`** | Phase 1 聊天内经主人审批后生效某条 L3 提案：必须带 `preview()` 展示精确 diff 并绑定 `target = { proposalId, baseVersion, proposedContentHash }`；通过 [tools.ts:169](../packages/server/src/agent/tools.ts#L169) 的 `ownerApproves` 强制确认，自动遵守 Telegram `channelMayApprove` 转 Inbox |
| **`scene-finder.playbook_edit` / `playbook_rollback` / `playbook_approve` / `playbook_reject`** | 插件 | 非 Typed Op | **`admin`** | **不设 `agentMay`**，Agent 与插件 iframe 均不可调用；Phase 2 由宿主原生 `OWN_SETUP` 面板（[PluginScreen.tsx:52](../packages/web/src/screens/PluginScreen.tsx#L52)）代表主人执行 |
| `scene-finder.identify` | 插件（Phase 2） | 非 Typed Op | **`write`** | 独立页工作台编排器（如实标记 `write` 反映写历史/统计副作用），带 `runId` 幂等键及 `recordInput`/`recordOutput` 脱敏 |

### 3.3 流程 Skill 体系与 Hook 合规（解决 P0-3）

- **内置只读基础 Skill**：`plugins/scene-finder/skills/scene-finder/SKILL.md`（永远只读，随版本更新）：
  1. **意图判定与视觉初筛**（非影视图立刻停止）；
  2. **先调 `scene-finder_memory(action="recall", attachmentIds=...)`**（内部按需算原图 dHash，实时拿回最新已批准 `playbook.md`、近似图历史、L2 纠错与引擎胜率——彻底消除先召回后算 dHash 的循环依赖，并解决长会话/Telegram 热更新问题！）；
  3. **必要时调 `scene-finder_prepare`**（拍屏/裁剪/镜像/多格拼图），亲眼检查回传 `frame`/`frames`（服务端 `runId` 硬计数最多微调 2 次）；
  4. **调 `scene-finder_search`**（按类型、密钥可用性与胜率选源），亲眼比对回传的预览帧；
  5. **身份对齐与台词计时**：用 `title_find`、`reelix(command="title.season")`、`reelix(command="anime.resolve")` 对齐作品（严禁在识剧流程中调 `anime.map`）；有清晰台词且缺精确时间戳时调 `subtitle_match_lines`；
  6. **防幻觉输出、闭环动作与 `memory(record)`**（仅传 `runId` + 最终判断，服务端组装可信事实）；遇主人纠错调 `feedback`，同类失误 ≥ 2 次调 `propose_rule`，需要立即生效则提示主人审批 `playbook_apply`。
- **可进化补充层与 `agent.prompt@1` 限制**：
  - [hooks.ts:20](../packages/core/src/hooks.ts#L20) 与 [hooks.ts:59-67](../packages/core/src/hooks.ts#L59-L67) 硬限制 `agent.prompt@1` 标题单行 ≤ 80 字符、正文非空且 **≤ 1,500 字符**，超出会被丢弃并计为插件失败。
  - 因此 `agent.prompt@1` **绝不**直接塞入 4 KB `playbook.md`！仅注入 **≤ 350 字符的短触发提示**（“当用户发送影视剧截图询问作品/集数/时间戳时，加载 `scene-finder` Skill 并先调用 `scene-finder_memory(recall)` 获取实时策略与历史纠错”）；完整已批准 `playbook.md`（存储上限 4 KB / 25 条）由 `recall` 按需实时返回，既不污染普通对话，又天然实现热更新。

### 3.4 端到端编排流程图

```mermaid
flowchart TD
    A["输入 1~4 张图: Web Chat / Telegram相册 / 独立页"] --> B["宿主接收层: 托管落盘 uploads/chat + 算 SHA-256 + 签发 attachmentId"]
    B --> C["host.ts 视觉路由: 按图选视觉模型 (纯文本自动切换 / 无视觉则先问确认)"]
    C --> D{"意图判断: 是识剧请求?"}
    D -- "否 (报错/设置/日常图)" --> Z0["正常对话回复, 不触发识图引擎"]
    D -- "是" --> E["scene-finder_memory (recall: 内部算原图dHash + 返回实时playbook与L2记忆)"]
    E --> F{"精确SHA-256命中或近似复核确认?"}
    F -- "是且未强制重跑" --> Z["输出结果卡片 + 动作闭环"]
    F -- "否" --> G["scene-finder_prepare (规范直立画布 + FFmpeg变换 + dHash + 生成runId)"]
    G --> G1["模型亲眼检查回传 frame/frames (runId硬计数最多微调2次)"]
    G1 --> H{"external_search 开启?"}
    H -- "否 (插件零外发)" --> I["跳过外部反搜, 仅用视觉知识与本地字幕"]
    H -- "是" --> J["scene-finder_search (单并发队列/缓存/即时拉取预览帧回传复核)"]
    J --> I
    I --> K["title_find + reelix title.season / anime.resolve 对齐 ID"]
    K --> L{"有清晰台词且缺精确时间戳?"}
    L -- "是" --> S["Core subtitle_match_lines (本地 isSidecarOf 优先 -> Phase 2 限量在线包)"]
    L -- "否" --> M["防幻觉分级输出 + 衔接播放/详情/下载卡片"]
    S --> M
    M --> Z
    Z --> N1["memory (record: 仅传runId与结论, 服务端组装事实写L1/更新L2胜率)"]
    Z --> N2{"主人确认 / 纠错 / 手动改框?"}
    N2 -- "是" --> N3["memory (feedback: 自动写L2纠错簿/来源模板)"]
    N3 --> N4{"同类失误 >= 2 或主人要求复盘?"}
    N4 -- "是" --> N5["memory (propose_rule: 写待审提案)"]
    N5 --> N6["L3 生效门禁: 聊天 playbook_apply (destructive+preview) 或 宿主 OWN_SETUP (admin)"]
```

---

## 4. 拍屏预处理、规范坐标、dHash 与防幻觉

### 4.1 唯一规范画布与变换顺序（解决 P2-1）

所有 Pixel 操作统一由宿主 `ctx.media`（内部调用 `ffmpeg`）执行，**严禁生成式重绘**：

1. **规范画布归一化**：先应用 **EXIF Orientation** 旋转到直立显示方向；动态图（GIF / Animated WebP）强制 `-frames:v 1` 取首帧；统一输出 `SAR=1`、SDR `yuv420p` sRGB 像素范围（HDR 输入明确做基础 tonemap 或 8-bit 截断降级并记录警告）。VLM、前端 Canvas 与 FFmpeg 全部以该直立画布的 `0..1000` 归一化坐标为唯一基准。
2. **组合优先级与顺序**：
   - 同时传入 `screenQuad` 与 `cropBox` 时以 **`screenQuad` 优先**；
   - 同时指定 `screenQuad` 与 `mirrored: true` 时，**先按原直立画布坐标执行 `perspective`，再对拉正图执行 `hflip`**（避免 VLM 或前端 Canvas 手算镜像角点）；
   - 若仅 `cropBox` + `mirrored: true`，先 `crop` 再 `hflip`。
3. **FFmpeg `perspective` 参数重排**：顺时针 `[TL, TR, BR, BL]` 映射为 FFmpeg `[TL, TR, BL, BR]`（`x0:y0=TL, x1:y1=TR, x2:y2=BL, x3:y3=BR`，`sense=source:interpolation=cubic`）。
4. **按 `aspectHint` 计算输出尺寸（不硬拉成 1280×720）**：
   - `16:9` → `1280×720`；`2.39:1` → `1280×536`；`4:3` → `1024×768`；`21:9` → `1280×548`；
   - `unknown` → 按矫正前四边形估算对边纵横比缩放，长边 ≤ 1280、宽高均为偶数。
5. **4 条几何合法性校验**：坐标在 `[0, 1000]`；严格凸四边形（相邻边叉积同号）；面积占原图 `[10%, 98%]`；长宽比偏离目标 ≤ 3×。失败自动降级为外接矩形 `crop`，再失败则保留原图并标记 `fallback_raw`。
6. **字幕/弹幕遮挡避坑**：对 `trace.moe` **禁止盲目裁掉底部 20% 字幕区**（会破坏 8×8 ColorLayout 网格对齐）。

### 4.2 64-bit dHash 精确规范（解决 P2-2）

```sh
ffmpeg -v error -i input.jpg -frames:v 1 -vf "scale=9:8:flags=area,format=gray" -f rawvideo pipe:1
```

- 必须加 `-frames:v 1`，并断言 stdout **严格等于 72 字节**（否则判为损坏/不可算哈希）。
- 全程使用 **`BigInt`** 计算 64 位指纹与汉明距离（严禁使用会截断为 32 位的 JS 位运算）。
- 同时计算灰度方差：方差过低（纯色/黑屏/片头黑场）标记 `lowEntropy: true`，不参与近似召回。
- **职责边界**：精确重复只看 **SHA-256**；**dHash（汉明距离 ≤ 6）仅用于候选召回**，需结合画幅、OCR 或模型复核，绝不直接等同于“同一时间同一帧”。区分 `originalDhash` 与 `processedDhash`。
- 多图匹配采用“整组排序 SHA-256 精确匹配 + 单图 dHash 召回候选”。
- **缓存键**：`(engineId, processedSha256, transformVersion, cutBorders, queryHash, providerModelVersion)`（不包含签名预览 URL）。

### 4.3 防幻觉分级与时间戳铁律

- **置信度**：`confirmed`（`trace.moe ≥ 0.90`、或模型比对预览帧确认、或字幕多行/高区分度命中、或播放器 UI 可读且作品一致）｜`likely`（多源吻合）｜`guess`（仅靠视觉模型记忆）。
- **精确时间戳铁律**：`season` / `episode` / `timestampS` 必须携带 `timestampSource`（`trace_moe` | `ui_ocr` | `local_subtitle` | `online_subtitle` | `find_scene` | `external_provider`）；严禁把 VLM 猜测写入精确时间戳字段。
- **Phase 1 动漫跨库约束**：无离线映射表且 `anime.resolve` 无法唯一确定 TMDB 季/集时，仅确认作品与 **AniList 集号**。

---

## 5. 三层记忆与分级自进化（安全门禁、并发与生命周期）

### 5.1 存储布局（全部落盘于 `ctx.folder()`）

```
<data>/plugin-data/scene-finder/
├── history.json              # L1 情景记忆账本（schemaVersion: 1，默认上限 50 条）
├── thumbs/                   # L1 缩略图（<= 320px / <= 20 KB JPEG，随 history 淘汰级联删除）
├── cache.json                # 引擎响应缓存（上限 500 条 / 5 MB，默认 24h，不存签名预览URL）
├── memory.json               # L2 语义与统计：corrections(<=100) + capturePresets(<=30) + engineStats(<=50桶 LRU)
├── playbook.md               # L3 演进策略（硬上限 4 KB / 25 条原子规则，由 recall 实时返回）
├── proposals.json            # L3 待审提案（上限 20 条 open / 50 条总计）
├── playbook-history/         # L3 快照（保留最近 20 版，支持一键回滚）
└── anime-mappings.json       # Phase 3 可选：离线精简版 AniList -> TMDB 映射缓存
```

### 5.2 宿主强制 L3 权限门禁（解决 P0-2）

Reelix 实际权限矩阵（核查自 [registry.ts:133-139](../packages/core/src/registry.ts#L133-L139) 与 [http.ts:481-489](../packages/server/src/http.ts#L481-L489)）：`read`/`write` 对聊天 Agent 和插件 iframe 均直接放行；`admin` 默认拒绝 Agent 与 iframe；`destructive` 强制经审批。

因此 L3 `playbook.md` 写入采用双通道真门禁：

1. **聊天通道（Phase 1）**：`scene-finder.playbook_apply` 声明为 **`effect: "destructive"`**，实现 `preview()` 返回精确 diff 并绑定 `target = { proposalId, baseVersion, proposedContentHash }`。经 [tools.ts:169](../packages/server/src/agent/tools.ts#L169) 的 `ownerApproves` 强制弹窗确认；若提案内容或 `playbook.md` 版本变化，旧审批自动失效；Telegram 自动遵守 `channelMayApprove`（无审批权限时转 Inbox）。
2. **独立页通道（Phase 2）**：`playbook_approve` / `playbook_reject` / `playbook_edit` / `playbook_rollback` 声明为 **`effect: "admin"`**（不设 `agentMay`），由宿主原生 `OWN_SETUP` 面板（[PluginScreen.tsx:52](../packages/web/src/screens/PluginScreen.tsx#L52)）代表已登录主人执行；iframe 与 Agent 均无法绕过。

### 5.3 并发控制、原子写与完整生命周期（解决 P1-7）

- **串行写队列 + 原子替换**：插件内所有涉及 `history.json` / `memory.json` / `proposals.json` / `playbook.md` / `cache.json` 的修改全部经过统一的进程内串行锁 `withStoreLock`，先写 `.tmp.<rand>`、`fsync` 后 `renameSync` 原子替换；跨文件操作（批准提案 → 快照旧版 → 写新版 → 更新提案状态）记录单步 `tx` 版本号，启动时自动清理残留 `.tmp.*` 与孤儿缩略图。
- **幂等键**：`record(runId)`、`feedback(historyId, payloadHash)`、`propose_rule(ruleFingerprint)`、`playbook_apply(proposalId, baseVersion)` 全部幂等，重试不会重复计数或重复创建提案。
- **容量与边界规则**：
  - `history_limit = 0`：不落盘历史，但仍允许无 `historyId` 直接提交 L2 纠错（附带可选 `mediaType` / `actualName` / `confusedFrom`），独立页详请走 30 分钟内存临时引用；
  - `pinned` 上限为 `Math.floor(history_limit * 0.5)`，防止全部收藏锁死硬上限；
  - 删除历史记录：级联删除对应 `thumbs/` 与关联临时预览，将引用该 ID 的提案 `evidenceIds` 中对应项标为 `deleted: true`（不破坏提案本身）；
  - `cache.json` 超 500 条或 5 MB 按 LRU 淘汰；`engineStats` 超 50 个组合键按 LRU 合并/淘汰；`proposals.json` 超 20 条 open 或 50 条总计拒绝新增或淘汰最旧已关闭项。

### 5.4 分层防 Prompt Injection（修正 P1-8 表述）

明确 `outsideLine`（[packages/plugin/src/index.ts:18-25](../packages/plugin/src/index.ts#L18-L25)）仅清洗控制字符/格式字符/空白与长度，**不能消除自然语言恶意指令**。因此采用务实的多层防护：

1. **字段分区存储**：外源证据、模型推断、主人确认事实、已批准规则分字段存储，互不混拼。
2. **L2 自动沉淀白名单**：仅接受结构化 ID、枚举与受限短标签（≤ 40 字符），拒绝将长段 OCR/网页摘要自动写入规则。
3. **数据区隔离**：`recall` 返回的 L2 提醒与 `playbook.md` 均作为**数据**出现在工具结果 / 用户消息中（Phase 2 `identify` 也按外源边界包装，绝不塞进 `system` 指令段）。
4. **人工审批终审**：L3 提案展示完整 diff 与关联证据，批准时重新校验长度、条数与 `proposedContentHash`。
5. **UI 纯文本渲染**：独立页全部外源字段严格用 `textContent` 渲染，严禁 `innerHTML` 与未校验外链。

---

## 6. 内核最小扩展规范（按 Phase 分期落地，零死代码）

### Phase 1 内核扩展

#### 6.1 托管图片附件协议与 `host.send` 统一落盘（解决 P1-1, P1-2）

- **现状**：`/api/upload`（[http.ts:457](../packages/server/src/http.ts#L457)）限 200 MB（8 MB 仅在 Composer）；拖拽路径被拼入本地化草稿，最终 `sendMessage` 只传 `{ data, mimeType }`，文本去重不可靠。
- **改动**：
  - 开设独立托管目录 **`<workspace>/uploads/chat/YYYY-MM-DD/<attachmentId>.<ext>`**（14 天启动/每日清理**只扫 `uploads/chat/`**，绝不误删用户在 `uploads/` 根目录上传的字幕或压缩包）。
  - `Composer.tsx`（[Composer.tsx:44](../packages/web/src/components/chat/Composer.tsx#L44)）与 Web API 改为传递结构化 `attachments` 引用；`host.send`（[host.ts:476](../packages/server/src/agent/host.ts#L476)）在落盘时校验单图 ≤ 8 MB、图片 magic bytes 与扩展名白名单（`.png/.jpg/.webp/.gif`），计算 `sha256` 并签发 `attachmentId`（仅将 `[attached image id=<attachmentId>]` 注入模型上下文）。
  - **边界处理**：`pendingAsk` 挂起或运行中 `steer` 收到图片时不静默丢图（挂起时提示图片已暂存或作为附加消息说明；`steer` 时同步传入托管附件 ID）；`saveRefusedTurn` 保留 `attachmentId` 引用。
  - **4 类副本保留策略**：`uploads/chat/` 原图（14 天）｜`<cache>/plugin-artifacts/scene-finder/` 预处理/预览临时帧（24 小时，随 `cache_clear` 可清）｜`ctx.folder()/thumbs/` 历史缩略图（随 `history_limit` 与删除级联清理）｜pi JSONL 会话内嵌复核帧（缩至 ≤ 1024px / ≤ 350 KB 控制膨胀）。原图过期后重载会话显示“原图已过期，请重新上传”。

#### 6.2 聊天视觉模型路由与无视觉模型降级（解决 P0-5）

- 聊天走 [host.ts](../packages/server/src/agent/host.ts) 的 `modelFor → router.pick → session.prompt`，不走 `ModelRouter.complete`。
- **改动**：在 `host.send` 收到含图消息时检查当前选定模型是否支持 `input.includes("image")`（[model-login.ts:82](../packages/server/src/model-login.ts#L82)）：
  1. 支持 → 正常执行；
  2. 首选为纯文本、但 `chat` 链（或 `background` 链）存在视觉模型 → **仅针对该次含图轮次/会话临时切至首个可用视觉模型**（不修改用户保存的默认配置，并在消息旁简短提示）；
  3. 全部角色均无视觉模型 → 若用户带明确识剧文字指令（或 Telegram `/id`），绕过模型直接以 `attachmentIds` 调用确定性 `scene-finder.prepare` + `search` 并返回可读结果；若仅发图无文字，**绝不静默上传第三方**，回复询问确认并提示前往 `Settings → Models` 配置视觉模型。

#### 6.3 Telegram `media_group_id` 相册聚合（解决 P1-3，应主人要求纳入 Phase 1）

- 在 [plugins/telegram/src/client.ts](../plugins/telegram/src/client.ts) 的 `TgMessage` 补充 `media_group_id?: string`。
- 在 [plugins/telegram/src/index.ts](../plugins/telegram/src/index.ts) 新增按 `(chat.id, sender, media_group_id)` 分组的短时聚合缓冲：
  - 防抖窗口 **800 ms**，最长等待上限 **2.5 s**；
  - 按 `update_id` 去重，按 `message_id` 排序，保留组内首个非空 `caption`；
  - 单批上限 **4 张**（超出部分按序丢弃并在回复中提示“已取前 4 张联合识别”）；
  - 插件收到 `abort` / 停止时安全清理计时器并 flush 或丢弃未发缓冲；
  - 单张照片保持零延迟直通，不受聚合影响。

#### 6.4 宿主托管媒体能力 `ctx.media` 与统一图片作用域（解决 P0-6, P1-2, Checker #3）

- **解决运行模式矛盾**：[manifest.ts:220](../packages/server/src/plugins/manifest.ts#L220) 与 [manager.ts:695](../packages/server/src/plugins/manager.ts#L695) 允许主人将无 `pi`/`native` 的插件切到 `process` 模式，而 `process` 模式禁止 `child_process` 与读取 `workspace/`。
- **改动**：新增 `uses.media: true` 声明及宿主受控 `ctx.media` 接口：
  - `readAttachment(attachmentId)` → 返回校验后的 `{ bytes, mimeType, sha256 }`（仅限当前会话/任务授权附件）；
  - `transformImage(src, ops)` → 宿主侧参数数组直传 `spawn("ffmpeg", ...)`（无 shell 拼接、限时 15s、限最大输出像素与字节），写入专属产物目录 `<cache>/plugin-artifacts/<pluginId>/<runId>/`，返回 `{ artifactId, width, height, applied, warning? }`；
  - `dhash(ref)` → 宿主执行 `-frames:v 1` 9×8 灰度输出（断言严格 72 字节）并用 `BigInt` 返回 `{ dhash, lowEntropy }`；
  - `saveArtifact(runId, bytes, mimeType)` → 将即时下载的 `trace.moe` 预览帧写入当前插件当前 `runId` 的产物目录，返回 `artifactId`（同时支持受限 `readArtifact` 与 `makeThumb`）。
- **统一授权校验（模型回传 / Web `/api/files` / `show(kind="image")` / Telegram `cardOut`）**：
  - [tools.ts:189](../packages/server/src/agent/tools.ts#L189) 同时支持旧 `out.frame` 与新 `out.frames?: string[]`（最多 4 张），插件返回的路径/引用**只允许位于该插件自身的 `plugin-artifacts/<pluginId>/` 目录内**（绝不放开整个 `workspace`/`pluginData`/`cache`）；
  - 回传给模型的复核帧自动规范缩至 **≤ 1024px / ≤ 350 KB**，单次工具调用总计 **≤ 1.2 MB**，防止 pi JSONL 膨胀；
  - 扩展 `/api/files` 与 [chat.ts:27](../packages/server/src/chat.ts#L27) `cardOut` 共用同一套 `isAllowedImagePath` / `artifactId` 鉴权逻辑。

#### 6.5 只读台词时间轴匹配 `subtitle.match_lines` — Phase 1 本地分支（解决 P1-9, P2-3）

- **位置**：[pipeline.ts:409](../packages/core/src/subtitles/pipeline.ts#L409) 附近新增 `defineOperation({ name: "subtitle.match_lines", effect: "read", tool: "subtitle_match_lines", ... })`。
- **关键修正**：
  - 查询 `file_episodes` **全部行**，完整保留合并集（如 `S01E01-E02`），不复用仅取首行的 `videosOf`；
  - 外挂文本字幕优先，使用 [translate.ts:90](../packages/core/src/subtitles/translate.ts#L90) 的 **`isSidecarOf`** 精确关联（禁用 `startsWith`）；
  - 内嵌文本字幕延迟提取（仅外挂未命中且限定目标季与语言）；
  - **硬预算与部分结果语义**：总超时 **15 秒**、最多扫 **30 个文件**、最多提取 **6 条内嵌轨**、单字幕文件 ≤ **2 MB**、支持 `AbortSignal` 与 `(fileIdentity, mtime, size)` 内存解析缓存；返回 `{ matches, partial, truncated, skippedFiles, searchedLocalFiles }`，明确区分“未命中”与“超时/超限未扫完”。
- **匹配算法**：Unicode NFKC + 内置轻量单字繁简折叠表（保留原始文本展示）+ 去标签标点 + CJK n-gram / 英文词元初筛 + 有界编辑距离；多行共现强制限定**同一文件、同一集、同一轨道的 60 秒窗口内**；短句/通用对白/歌词/片头降权，并检验 Top-1 与 Top-2 分差防止误报。

### Phase 2 内核扩展（按无死代码原则延迟至首个消费者落地）

#### 6.6 `ModelRouter.complete` & `ctx.model.complete` 多模态图片支持（解决 P1-4, P2-5）

- 同步扩展 [packages/plugin/src/index.ts:264](../packages/plugin/src/index.ts#L264) `ModelRequest`、[context.ts:602](../packages/server/src/plugins/context.ts#L602) `ModelAccess`、[models.ts:176](../packages/server/src/models.ts#L176) `ModelRouter.complete` 与测试适配器。
- 保留 100,000 字符文本上限与 `modelTurn` 串行队列；图片硬上限最多 4 张、单张 ≤ 8 MB、总计 ≤ 16 MB（IPC `v8.serialize` 原生保留 `Uint8Array`）。
- 传入图片时过滤 `input.includes("image")` 模型（未配置角色时遍历 `getAvailableSnapshot()` 筛选支持视觉的模型）；纯文本模型记为 `capability: "images"` 跳过，**绝不调用 `rest()`**。
- 为单次 `identify` 设总供应商尝试上限（如 3 次）与总截止时间（60 秒）。

#### 6.7 `subtitle.match_lines` 在线只读分支（解决 P1-10）

- 从 `searchSubtitles` 抽出**纯只读候选查询函数 `searchSubtitleCandidates`**：接受已知本地信息、**不计算/外发视频哈希、不执行 `linkDouban` 写库**、保留结构化 `Outcome`（调用前先检查冷却状态 `siteRecord`）。
- 禁止把 OCR 台词发送给仅支持片名检索的字幕站点。
- 下载份数上限（1～3 份，默认 2）按**整个 `runId` 累计**（覆盖多候选与重试）；压缩包解压硬预算：最多 20 个文件、累计 ≤ 10 MB、拒绝嵌套压缩包与路径穿越，`finally` 彻底删临时目录。
- 在线结果明确标注“基于外部字幕时间轴，不同片源可能存在数秒偏移”。

#### 6.8 插件页图片上传、`/run` 限流与 `reelix.open`（解决 P1-11, P1-12）

- **避免 21 MB Base64 穿 iframe JSON**：独立页上传图片通过宿主原生上传层（`OWN_SETUP` 或宿主受控 `/api/upload` 封装）换取 `attachmentId`；同时为 `/api/plugin-screens/:plugin/run` 增加**解析前请求体硬限制（2 MB，显式 413）**与请求取消 `AbortSignal` 传入 `OperationCall.signal`。
- **历史与原图展示**：历史分页接口仅返回 ≤ 20 KB 的受限缩略图 `data:` URL；详情页按需读取受限分辨率预处理图/预览图；原图过期时明确引导重新上传；`history_limit=0` 保留 30 分钟内存临时详情引用。
- **`reelix.open` 安全导航与真实路由**：
  - `{ kind: "inbox" }` → `/inbox`
  - `{ kind: "title", id }` → 修正为真实路由 **`/library/:titleId`**（[router.tsx:30](../packages/web/src/app/router.tsx#L30)），校验正则兼容 **`/^(?:movie|tv|local):[A-Za-z0-9_-]{1,40}$/`** 并核验作品存在；
  - `{ kind: "play", titleId, season?, episode? }` → 宿主调 `title.play` 获取链接并由**宿主弹出自己的播放器选择弹窗**（iframe 永远不接触外链）；
  - `{ kind: "chat", draft }` → 剥离控制字符 ≤ 500 字，导航至聊天页，**绝不覆盖用户已有未发送草稿，绝不自动提交**；
  - 保留专用 `MessageChannel`，增加用户手势与节流防 iframe 自动连续跳转。

---

## 7. 内置插件 `plugins/scene-finder` 分阶段 Manifest 与契约

### 7.1 分阶段增量 Manifest（解决 P2-5, Checker #1/#2）

**Phase 1 Manifest（仅含 Phase 1 真实消费者字段，零死代码）：**

```json
{
  "name": "reelix-plugin-scene-finder",
  "version": "0.1.0",
  "description": "Identifies movies, TV shows and anime from screenshots and photos of screens, using skills, atomic tools, memory and self-evolution.",
  "private": true,
  "type": "module",
  "license": "MIT",
  "keywords": ["reelix-plugin"],
  "peerDependencies": { "@reelix/plugin": "*" },
  "reelix": {
    "api": 0,
    "id": "scene-finder",
    "category": "assistant",
    "entry": "./src/index.ts",
    "runtime": "in-process",
    "settings": "./settings.schema.json",
    "optional": false,
    "uses": {
      "media": true,
      "operations": {
        "prepare": "read",
        "search": "read",
        "memory": "write",
        "history": "read",
        "history_get": "read",
        "history_delete": "write",
        "memory_list": "read",
        "memory_upsert": "write",
        "memory_delete": "write",
        "proposals_list": "read",
        "playbook_get": "read",
        "playbook_apply": "destructive",
        "playbook_edit": "admin",
        "playbook_rollback": "admin",
        "playbook_approve": "admin",
        "playbook_reject": "admin",
        "cache_clear": "write",
        "stats_reset": "write",
        "status": "read",
        "test": "write"
      },
      "tools": ["prepare", "search", "memory"],
      "skills": true,
      "hooks": ["agent.prompt@1"],
      "runs": ["title.find", "title.season", "anime.resolve", "subtitle.match_lines"],
      "network": ["config:trace_moe_url", "config:animetrace_url"],
      "secrets": [{ "name": "trace_moe_key", "origin": "trace_moe_url" }]
    }
  }
}
```

- **Phase 2 Manifest Delta**：新增 `"screen": { "entry": "./screen/index.html", "title": "Scene finder", "icon": "sparkles", "kit": 1 }`、`"model": { "roles": ["chat", "background"], "unmetered": true }`、`"identify": "write"`、`uses.network` 追加 `config:saucenao_url` / `config:google_vision_url` / `config:serpapi_url` / `config:find_scene_url`、`uses.secrets` 追加对应 **`{ name, origin }`** 绑定（[manifest.ts:88](../packages/server/src/plugins/manifest.ts#L88)）。
- **Phase 3 Manifest Delta**：新增 `owns.seams`（见 §7.3）及离线映射源域名 `config:anime_mapping_url`。
- **检查器实战要点**：首次创建必须先写入合法空壳 `settings.schema.json`，再运行 `reelix plugin check plugins/scene-finder --write-settings`；内置插件验收要求 **`reelix plugin check` 零错误且零警告**。
- **上传安全选项**：向第三方引擎上传图片的 `ctx.http.fetch` 调用一律设 `confidential: true`、`redirect: "manual"`（避免跨源重定向剥离请求头/body 后把图片误转他站），multipart 统一按 `Uint8Array` 编码（参考 `plugins/telegram/src/client.ts` 的 `multipart`）。

### 7.2 核心设置项与 TypeScript 关键契约（修正循环依赖与状态归属）

**设置项核心字段（Phase 1 起生效）：** `external_search`（默认 `true`）、`enable_trace_moe`（`true`）、`enable_animetrace`（`true`）、`memory_auto_propose`（`true`）、`evolution_min_repeats`（`2`，范围 `2..10`）、`history_limit`（`50`，范围 `0..200`）、`cache_hours`（`24`，范围 `0..168`）、Advanced `trace_moe_url` / `trace_moe_media_url`（预览媒体源，默认 `https://media.trace.moe`） / `animetrace_url`。Phase 2 增量：`model_preference`（`"chat" | "background"`）、`online_subtitle_lookup`（`true`）、`online_subtitle_max_packs`（`2`，范围 `1..3`）、`enable_saucenao` / `enable_google_vision` / `enable_serpapi_lens` / `enable_find_scene`（默认 `false`）及各自 `*_url`。

```ts
export type MemoryInput =
	| { action: "recall"; attachmentIds?: string[]; runId?: string; mediaType?: MediaGuess; captureKind?: CaptureKind; cues?: string[]; suspectTitles?: string[] }
	| { action: "record"; runId: string; best?: SceneMatchJudgment; candidates: SceneMatchJudgment[]; mediaType: MediaGuess; captureKind: CaptureKind; presetKey?: string; subtitles?: string[]; notes?: string }
	| { action: "feedback"; historyId?: string; feedback: Exclude<FeedbackState, "pending">; correctedTo?: { reelixId?: string; title: string; season?: number; episode?: number }; confusedFrom?: string; preset?: CapturePresetInput; visualCues?: string[]; reason?: string }
	| { action: "propose_rule"; title: string; op: "add" | "update" | "remove"; targetRuleId?: string; ruleText: string; rationale: string; evidenceIds: string[] }
	| { action: "stats" };

export type SceneMatchJudgment = {
	title: string;
	year?: number;
	kind: "movie" | "tv" | "anime";
	reelixId?: string; // ^(?:movie|tv|local):[A-Za-z0-9_-]{1,40}$
	anilistId?: number;
	season?: number;
	episode?: number;
	timestampS?: number;
	timestampSource?: TimestampSource;
	confidence: Confidence;
};
```

> 关键点：`MemoryInput.record` 不再接受模型传入的文件路径、哈希、缩略图或 `enginesUsed` 统计；服务端按 `runId` 直接从受控运行态读取真实事实并落盘。

### 7.3 Phase 3 Seam 修正与浏览器实验扩展（解决 P1-14）

因为 [seams.ts:298](../packages/core/src/seams.ts#L298) 的 `ownedSpec` 硬编码 `outcomes: false`，自定义 Seam **不能**直接返回 `Outcome` 联合体。因此 `scene-finder:provider@1` 的 `result` 改为显式联合 JSON Schema，并对元素字段/数量/长度做严格校验（禁止返回本地文件路径）：

```json
"owns": {
  "seams": {
    "scene-finder:provider@1": {
      "summary": "Extra scene/quote recognition engines called by scene-finder_search.",
      "methods": {
        "search": {
          "limitMs": 20000,
          "result": {
            "oneOf": [
              {
                "type": "object",
                "required": ["status", "candidates"],
                "properties": {
                  "status": { "const": "ok" },
                  "candidates": {
                    "type": "array",
                    "maxItems": 10,
                    "items": {
                      "type": "object",
                      "required": ["title", "provider"],
                      "properties": {
                        "title": { "type": "string", "maxLength": 200 },
                        "provider": { "type": "string", "maxLength": 40 },
                        "year": { "type": "integer" },
                        "episode": { "type": "integer" },
                        "timestampS": { "type": "number" },
                        "score": { "type": "number" },
                        "excerpt": { "type": "string", "maxLength": 300 },
                        "url": { "type": "string", "maxLength": 500 }
                      },
                      "additionalProperties": false
                    }
                  },
                  "note": { "type": "string", "maxLength": 200 }
                },
                "additionalProperties": false
              },
              {
                "type": "object",
                "required": ["status"],
                "properties": {
                  "status": { "enum": ["rate_limited", "needs_verification", "unavailable"] },
                  "message": { "type": "string", "maxLength": 200 },
                  "url": { "type": "string", "maxLength": 500 }
                },
                "additionalProperties": false
              }
            ]
          }
        }
      }
    }
  }
}
```

- **调用控制**：`external_search: false` 时严禁广播 `ctx.seams.call`；输入传受限图片字节（≤ 1 MB JPEG）而非本地文件系统路径。
- **浏览器反搜实验扩展（百度 / Yandex）**：默认关闭的独立实验插件实现 `scene-finder:provider@1`；**前置单独立项**为 `reelix:browser@1` 的 `BrowserAction` 增加受控本地文件上传动作，并明确仅在本地隔离 Chromium（`!browser.external`）下运行，遇验证码走 [verification/SKILL.md](../skills/verification/SKILL.md) 转交 Inbox；同时必须补齐 `test/check.ts` 的 `plugins` / `pluginSeams` 检查录制。
- **AniList → TMDB 离线映射**：同步精简版 `Fribb/anime-lists` / `PlexAniBridge-Mappings` JSON 至 `ctx.folder()/anime-mappings.json`，与 `anime.resolve` 协作精确换算多季番剧季集偏移。

---

## 8. 独立页设计（Phase 2）、安全验收与开工清单

### 8.1 独立插件页（Phase 2，Plugins 下，先走 Google Stitch）

- **视觉门禁**：编码 `screen/index.html` 前按 [CLAUDE.md](../CLAUDE.md) 告知主人并获同意，在 Google Stitch 项目 **Reelix (`16721641023135393096`)** 中以 *Marquee* 与 *Paper* 双主题生成多个变体并由主人选定。
- **3 个子路由**：`/plugins/scene-finder`（宿主上传 + 历史分页缩略图）｜`/plugins/scene-finder/record/<id>`（原图/预处理对比、Canvas 4 角点拖拽微调重跑、确认/纠错、`reelix.open` 闭环）｜`/plugins/scene-finder/memory`（L2 纠错簿/模板增删改、引擎胜率、清缓存/重置统计；L3 待审提案审批/编辑/20 版快照回滚经宿主原生 **`OWN_SETUP`** 面板执行）。

### 8.2 分阶段实施与必过验收矩阵

| 阶段 | 交付范围 | 必过自动化与端到端验收 |
| --- | --- | --- |
| **Phase 1（MVP，零额外费用）** | 内核：`uploads/chat/` 托管附件 + `host.send` 落盘/清理 + `host.ts` 视觉路由；Telegram `media_group_id` 相册聚合；`ctx.media`（托管 FFmpeg + dHash + 产物目录）+ `tools.ts` `out.frames`（受限目录/大小）；`subtitle.match_lines` 本地分支（`isSidecarOf` + 合并集 + 15s 预算 + 繁简折叠）。插件：`plugins/scene-finder`（Phase 1 Manifest + 3 Typed Tools + 全部管理 ops + `SKILL.md` + `trace.moe`/`AnimeTrace` + 三层记忆 + 四语 locale） | ① `external_search: false` 零外发测试（含 `status`/`test`）；② 聊天 4 组视觉路由测试（纯文本首选 / 视觉备选 / 无视觉模型 / 运行中追加图）；③ Telegram 相册（4 张排序/去重/caption/超限/停止 flush）；④ L3 门禁测试（Agent 无法调 `admin`、`playbook_apply` 篡改内容后审批失效、Telegram `channelMayApprove`）；⑤ 真实 FFmpeg（EXIF 旋转、`hflip`+`perspective`、非 16:9、GIF、72 字节 `BigInt` dHash）；⑥ 记忆并发写队列、崩溃 `.tmp` 恢复、`history_limit=0` 与级联删除；⑦ `reelix plugin check` **零错误零警告** + `npm run typecheck` + `npm test` |
| **Phase 2（真人增强 + 在线字幕 + 独立页）** | 内核：`ModelRouter.complete` / `ctx.model.complete` 多模态图片支持；`subtitle.match_lines` 在线只读分支；`/run` 2 MB 限体与 `AbortSignal`；`reelix.open`（`/library/:titleId` + 宿主播放弹窗）。插件：Phase 2 Manifest Delta + `google-vision` / `serpapi-lens` / `saucenao` / `find-scene` + `identify` + Stitch 定稿后的 `screen/index.html` + `OWN_SETUP` 面板 | Fake Server 全引擎桩（含 `trace.moe` 402/300s 预览过期、`AnimeTrace` `enabled=false` 过滤、SerpApi 500 KB 阶梯压缩）、在线字幕无写库/临时解压清理/多包累计上限、Web/WebKit 1440px & 360px 双主题全流程（含手动拉框重跑、`OWN_SETUP` 审批回滚与 `reelix.open`） |
| **Phase 3（生态扩展与实验能力）** | 主插件 `owns.seams: "scene-finder:provider@1"` + 离线 `anime-mappings.json`；`BrowserAction` 受控上传动作（单独立项）；默认关闭的百度/Yandex 实验扩展插件 | 第三方 Seam 联合 Schema 与超时/状态降级校验、多季番剧 AniList→TMDB 偏移换算测试、隔离 Chromium 遇验证码转交 Inbox 测试 |
