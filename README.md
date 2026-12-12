# Agent Memory

Antigravity CLI / App 的本地记忆插件。短期事项按 ID 读取，事实与程序按范围检索。Node.js 24+ 即可运行。

## 安装与升级

新安装在插件根目录执行以下命令。旧版用户请先完成备份和副本验证。

```sh
node --version
agy plugin validate --strict --json .
agy plugin install .
agy plugin list --json
```

0.2.0 使用 SQLite **v6**。首次可写打开会自动升级 v1～v5。只读入口遇到旧库会提示升级。旧版插件无法直接使用 v6。

1. 停止旧 daemon、Hook 和常驻 MCP 的写入。对 `MEMORY_DATA_DIR` 做一致备份，保留 WAL、`pending-stops`、`no-capture` 以及游标指向的原始转录。保留旧插件版本。
2. 先在隔离副本运行以下命令。`release` 为示例范围。范围名称可从数据库的 `SELECT DISTINCT scope FROM memory_queue` 和 `transcript_cursor` 查询。升级只需一次，回填按范围运行。
3. 核对完整性、回执、游标、待处理数量与回填统计。正式切换时将 Hook、MCP 和 daemon 一起更新，使用相同数据目录，重启宿主。回滚时成套恢复备份和旧插件。

```sh
node src/organizer/maintenance.mjs --db ./copy/memory.sqlite --scope release --upgrade
node src/organizer/maintenance.mjs --db ./copy/memory.sqlite --scope release --repair
node experiments/replay.mjs --db ./copy/memory.sqlite
```

`--repair` 按原转录文件标识、代次、字节偏移、正文和来源权限核对。匹配时补原观察时间、输入类型和引用，旧修订的直接来源仍为未知。原文件移位或改写时保留不确定项。回填前暂停消费，以免旧证据缺少时间边界。单独运行维护命令只查看积压。`--expire` 归档过期短期事项，`--clear-done` 还会清空已完成事件的正文与引用，保留去重键和来源 ID。清理前请保留回放副本。

## 数据范围与接收方

**新采集和旧库数据默认仅限本机。** 宿主 MCP 与 Hook 默认按云端接收方过滤。使用可信本地模型时，将宿主进程的 `MEMORY_RECIPIENT` 设为 `local`。云端宿主在没有获准数据时会看到空目录。本机 daemon 可单独消费私密证据。

| 变量 | 生效范围 |
|---|---|
| `MEMORY_DATA_DIR` | 绝对路径，默认 `~/.agent-memory`。所有入口共用。 |
| `MEMORY_SCOPE` | 默认按工作区集合生成，无工作区时按会话隔离。固定值会让相同范围的会话共享记忆。 |
| `MEMORY_CONTEXT` | 默认检索情境，例如 `staging`。单次搜索可指定 `context`。 |
| `MEMORY_ROOT_CONVERSATION_ID` | 可信启动器提供的当前根会话 ID。只在与本次 ID 相同且无父会话、代理身份或禁止采集标记时生效。 |
| `MEMORY_CAPACITY` | 短期清单上限 15～20，默认 18。 |
| `MEMORY_RECIPIENT` | MCP 与 Hook 的接收方，`cloud` 或 `local`。由宿主环境指定。 |
| `MEMORY_CAPTURE_PURPOSES` | 仅对新采集边界授权。逗号分隔的 `local,cloud,rsi,cortex,training`，默认 `local`。额外用途必须固定 `MEMORY_SCOPE`。`cortex` 和 `training` 仅保留标记。 |

只有确认该范围的原文、引用及派生内容可以交给对应接收方时才授权。常见本机路径、内网地址、口令和凭据字面量会保留在本机。模式匹配无法识别所有秘密。云端整理视图省略原会话 ID、来源路径、配置情境与执行反馈自由文本。派生记录继承限制。

宿主可通过 Hook 的显式根 ID、可信启动器或 MCP 元数据确认根会话。标准 Hook 字段不保证提供根 ID，缺少证明时请在首次 Stop 前调用 `short_term_list`。早期采集的证据保留原权限。模型回复最高为 `worker`。[Antigravity Hook 字段](https://antigravity.google/docs/hooks/)

## 整理与观测

默认 `MEMORY_MODE=subagent`。宿主按需调用 `memory-organizer`。首次 Hook 仅提示清单版本及模式，后续按修订发送变化摘要。子代理按同一权限连续消费，遇到 `FRESH_ORGANIZER_REQUIRED` 由新的整理会话接手。

后台消费时，在宿主和独立进程中设置 `MEMORY_MODE=daemon`。以下 PowerShell 示例使用本机 OpenAI 兼容端点，模型名和端口按本机服务配置。

```powershell
$env:MEMORY_MODE = 'daemon'
$env:MEMORY_API_STYLE = 'openai'
$env:MEMORY_API_BASE_URL = 'http://127.0.0.1:8080/v1'
$env:MEMORY_API_MODEL = 'local-model'
node src/organizer/daemon.mjs --once
```

省略 `--once` 后常驻。每轮对每个可领取范围各处理一批。单批共享 90 秒模型调用期限与 120 秒租约。失败批先等待 30 秒，连续失败时延迟翻倍，最长一小时。统计包含 Stop、未读字节、队列、最老等待、重试、净消化、扫描字节、请求体字节和模型输入字节。字节数无法直接换算为计费 token。

`MEMORY_API_STYLE` 支持 `openai`、`gemini` 和 `claude`。HTTP 通过 `MEMORY_API_KEY` 可选鉴权。非回环 HTTP 服务必须使用 HTTPS。远程 HTTP 和一次性 Claude CLI 都需要 `MEMORY_ALLOW_CLOUD=1` 及固定范围，且仅能领取已有 `cloud` 授权的事件。CLI 需要本机已登录的 `claude`，每次使用空工作目录，禁用工具、MCP、Hook、技能与会话持久化。接收端自身的保留策略独立于插件。

## 读取和反馈

| 工具 | 行为 |
|---|---|
| `short_term_list`、`short_term_read({id})` | 查看当前范围的目录、指定正文与来源。 |
| `search({text,context?,runId?})` | 在可见候选中选最多四个短标题和会话句柄。`REFINE_QUERY` 表示需缩小范围，`NO_EVIDENCE` 时停止重复查询。 |
| `read({handle,version?,runId?})` | 查看证据。历史程序版本另发 `executionHandle`，实际执行旧版时用它上报。 |
| `report_use({handle,runId})` | 标记本次实际采用的版本。需先用相同运行 ID 调用 `read`。 |
| `report_outcome({handle,runId?,status,failedStep?,outwardDone?,detail?})` | 状态支持 `ok`、`failed`、`fallback`。步骤从 1 开始，详情最多 240 字。 |
| `organizer_pull_batch`、`organizer_commit` | 整理器专用。按固定租约分页，读取修订目标后提交。 |

将同一不含隐私的 `runId` 贯穿一次尝试。`memory_usage` 分开记录召回、打开、采用、执行结果。重复回执幂等，改报冲突返回 `RUN_CONFLICT`。兼容省略运行 ID 的旧调用，此时不记检索轨迹，回执也无法按运行去重。没有当前版回执时 `lastOutcome`、`recentFailures` 和 `fallbackVersion` 都为 `null`。

## 本机桥接与验证

```sh
node src/bridge/export.mjs --scope release --since-outcome-id 42 --db ./memory.sqlite
node src/bridge/promotions.mjs --workspace ./workspace --context staging
npm install
npm test
agy plugin validate --strict --json .
```

本机 `export.mjs` 保留 v1 程序、历史、执行回执及转录游标，含本机路径。`--since-outcome-id` 只筛选回执。两个导出入口均可用 `--purpose rsi` 获取限用途快照，省略转录游标、来源、会话值与反馈详情。请勿将本机快照发布到仓库。

开发依赖用于上游 J2 测试。插件可独立运行。[架构与实验](./DESIGN.md) · [插件管理](https://antigravity.google/docs/marketplace/)
