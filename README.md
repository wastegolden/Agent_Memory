# Agent Memory

这是面向固定环境的独立版，可在不安装 PA Core 的情况下使用。这里保留了分流时最新版本 `97fe3da` 的修复和可选接口。需要跟随 Personal Agent 联动开发时，请使用 [PA Core Memory](https://github.com/wastegolden/PA_C_Memory)。

**PA 功能默认关闭。** 常规使用无需设置任何 `PA_*` 变量。若宿主继承了其他项目的环境设置，可在本插件的 Hook、MCP 和整理器进程中显式设为 `PA_INITIATIVE=0`。普通采集与整理仍按下文的 `MEMORY_*` 设置运行。

本版保留插件 ID `agent-memory`、MCP 服务 `agent-memory_memory` 和数据目录 `MEMORY_DATA_DIR`（默认 `~/.agent-memory`）。PA 版 0.4.0 起使用独立的 `pa-c-memory`、`pa-c-memory_memory` 和 `PA_MEMORY_DATA_DIR`（默认 `~/.pa-c-memory`）。两版应使用不同的数据目录。

本版 0.3.1 起支持同一宿主安装两个版本。普通环境默认只启用本版。若设置了 `PA_MEMORY_PLUGIN_ROOT` 或 `PA_MEMORY_DATA_DIR`，默认启用 PA 版。可在启动宿主前用 `MEMORY_ACTIVE_PLUGIN=agent-memory` 显式选择本版，或用 `MEMORY_ACTIVE_PLUGIN=pa-c-memory` 选择 PA 版。无效 ID 会让两版都停止宿主采集和工具调用。切换版本请重启宿主并新开会话。独立运行的 daemon 和维护命令仍使用各自的插件与数据目录。

Antigravity CLI / App 的本地记忆插件。短期事项按 ID 读取，事实与程序按范围检索。Node.js 24+ 即可运行。

需要时可显式设置 `PA_INITIATIVE=1` 启用[元记忆、前瞻核查和空闲整理](INITIATIVE.md)。可再设置 `PA_BELIEFS=1`，跨会话复核同版程序的候选判断。

## 安装与升级

新安装在插件根目录执行以下命令。旧版用户请先完成备份和副本验证。

```sh
node --version
agy plugin validate --strict --json .
agy plugin install .
agy plugin list --json
```

0.3.0 使用 SQLite **v7**。首次可写打开会自动升级 v1～v6。只读入口遇到旧库会提示升级。旧版插件无法直接使用 v7。**默认整理模式改为 daemon**。尚未配置后台模型时，采集边界会保存在本机，等待消费者读取。需要延续旧行为时显式设置 `MEMORY_MODE=subagent`。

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

## 专用 agy 会话

在启动 Antigravity 的环境里配置以下变量。示例仅适用于允许向已登录 agy 账户发送新证据的工作范围。为互不共享记忆的工作区分别设置 `MEMORY_SCOPE`。CLI 需在 PATH 中，支持[连续多轮输入](https://antigravity.google/docs/cli/headless/)和自定义主角色。

```powershell
$env:MEMORY_MODE = 'daemon'
$env:MEMORY_API_STYLE = 'agy'
$env:MEMORY_SCOPE = 'example-project'
$env:MEMORY_ALLOW_CLOUD = '1'
$env:MEMORY_CAPTURE_PURPOSES = 'local,cloud'
agy
```

插件在 SessionStart 或 Stop 唤起后台进程。同一范围共用一个整理器，前台继续通过 MCP 检索。无待办时不调用模型，自动进程空闲约 10 分钟后退出。`MEMORY_API_MODEL` 可指定 agy 模型。宿主和后台使用同一账号时仍消耗该账号额度。旧数据的用途位保持原值，本机专用证据只能交给本机模型。

- 普通事件默认从最早入队起等 300 秒，同范围各前台结束后才整理。前台返回会让出普通批次，采集继续。`MEMORY_BATCH_SECONDS` 和 `MEMORY_MAX_WAIT_SECONDS` 仍接受 0～86400 的整数，后者须大于或等于前者。默认 600 秒只标记需要核实的活动，不会自动放行。重试和 `--once` 也要等前台空闲。
- 用户直接提出的更正、遗忘优先于“请记住”和普通事件。待核实期间，同范围的检索、旧句柄、短期目录、使用回报和核查读取暂返 `MEMORY_PENDING`。请以用户当前指令为准，等待确认后重新检索。普通问答、模型输出和引用中的指令不会自动撤回记录。
- `MEMORY_AUTOSTART=0` 关闭自动启动。`node src/organizer/daemon.mjs --stop` 请求当前固定范围的 agy 整理器在本批后退出。升级时先退出仍在触发 Hook 的宿主。停用自动启动后也可手动运行同一入口，`--once` 跳过合批等待并按范围各处理一批。
- `node src/organizer/maintenance.mjs --scope example-project` 查看积压。agy 会依据自身策略留存独立会话记录。

### 本机恢复

在指向同一库的本机维护终端单独设置 `MEMORY_RECIPIENT=local`，用上面的积压命令查看 `overdue` 和 `pendingRequests`。仅在核实后使用以下命令。

- 异常退出漏掉 Stop 时，先确认该会话已经结束、最后的用户请求已妥善处理。用 `node src/organizer/maintenance.mjs --scope example-project --release-foreground <会话ID>` 释放该范围内一条已过核实时间的活动。其他会话仍受保护。
- 明确撤销授权的原话限本机处理，暂停该范围的读取与自动整理。先在实际配置或授权端撤权并确认生效，再用 `node src/organizer/maintenance.mjs --scope example-project --resolve-request <队列ID>` 确认这一项已处理。此命令只关闭指定的未领取请求，保留原数据和权限配置。误识别或人工处理完毕的更正、遗忘也可逐项确认。直接关闭尚未处理的请求会使旧内容重新可读。

识别限于可确认的 owner 原话、已写入的完整转录行和支持的指令开头。尚未写出的原话无法拦截，已交给模型的上下文不会被远程擦除。默认保留本机审计数据。详见[整理协议](DESIGN.md#整理协议)。

## 其他整理方式

兼容模式 `MEMORY_MODE=subagent` 由宿主按需调用 `memory-organizer`。子代理按同一权限连续消费，遇到 `FRESH_ORGANIZER_REQUIRED` 由新的整理会话接手。

后台消费时，在宿主和独立进程中设置 `MEMORY_MODE=daemon`。以下 PowerShell 示例使用本机 OpenAI 兼容端点，模型名和端口按本机服务配置。

```powershell
$env:MEMORY_MODE = 'daemon'
$env:MEMORY_API_STYLE = 'openai'
$env:MEMORY_API_BASE_URL = 'http://127.0.0.1:8080/v1'
$env:MEMORY_API_MODEL = 'local-model'
node src/organizer/daemon.mjs --once
```

省略 `--once` 后常驻。每轮对每个可领取范围各处理一批。单批共享 90 秒模型调用期限与 120 秒租约。失败批先等待 30 秒，连续失败时延迟翻倍，最长一小时。统计包含 Stop、未读字节、队列、最老等待、重试、净消化、扫描字节、请求体字节和模型输入字节。字节数无法直接换算为计费 token。

其他 `MEMORY_API_STYLE` 取值为 `openai`、`gemini` 和 `claude`，需单独运行 daemon，默认可立即领取。HTTP 通过 `MEMORY_API_KEY` 可选鉴权。非回环 HTTP 服务必须使用 HTTPS。远程 HTTP 和一次性 Claude CLI 都需要 `MEMORY_ALLOW_CLOUD=1` 及固定范围，且仅能领取已有 `cloud` 授权的事件。Claude CLI 使用本机已登录的 `claude`，每次使用空工作目录，禁用工具、MCP、Hook、技能与会话持久化。

## 读取和反馈

短期事项结束后，`short.archive` 让它退出清单和按 ID 读取。`short.promote` 把有长期价值的内容登记成事实或程序，保留指向当前可见目标的入口。未到期的未完成事项不能直接归档。

`long.remove` 执行逻辑删除。新删除版本只保留标记和操作依据。重新使用相同 ID 时，日常读取、程序回退、执行反馈、整理器和 RSI 快照只使用最近一次删除之后的版本。更正仍使用 `long.put`。本机审计历史、短期归档正文、原始对话、已生成的快照可能仍有原文，删除操作不会擦除这些副本。

| 工具 | 行为 |
|---|---|
| `short_term_list`、`short_term_read({id})` | 查看当前范围的目录、指定正文与来源。 |
| `search({text,context?,runId?})` | 在可见候选中选最多四个短标题和会话句柄。`REFINE_QUERY` 表示需缩小范围，`NO_EVIDENCE` 时停止重复查询。 |
| `read({handle,version?,runId?})` | 查看证据。历史程序版本另发 `executionHandle`，实际执行旧版时用它上报。 |
| `report_use({handle,runId})` | 标记本次实际采用的版本。需先用相同运行 ID 调用 `read`。 |
| `report_outcome({handle,runId?,status,failedStep?,outwardDone?,detail?})` | 状态支持 `ok`、`failed`、`fallback`。步骤从 1 开始，详情最多 240 字。 |
| `organizer_pull_batch`、`organizer_commit` | 整理器专用。按固定租约分页，读取修订目标后提交。 |

执行程序后沿用 `report_use` 的句柄和运行 ID。成功调用 `report_outcome({handle,runId,status:"ok"})`，第一步失败调用 `report_outcome({handle,runId,status:"failed",failedStep:1})`，发生回退调用 `report_outcome({handle,runId,status:"fallback"})`。结果字段为 `status`。传入 `outcome` 会返回 `INVALID_INPUT`，没有回执入库。

插件清单为 `report_use` 和 `report_outcome` 设置了 `eager: true`。调用仍遵守宿主权限和静默核查限制。单独注入 MCP 服务的客户端可能不读取插件清单，调用格式也写在规则和工具描述里。

将同一不含隐私的 `runId` 贯穿一次尝试。`memory_usage` 分开记录召回、打开、采用、执行结果。重复回执幂等，改报冲突返回 `RUN_CONFLICT`。兼容省略运行 ID 的旧调用，此时不记检索轨迹，回执也无法按运行去重。当前版没有常规回执时 `lastOutcome`、`recentFailures` 和 `fallbackVersion` 都为 `null`。

同时启用 `PA_INITIATIVE=1` 和 `PA_BELIEFS=1` 时，当前程序的前台读取可附带 `beliefHint`。若判断影响本次执行，首次 `report_use` 可附带 `beliefId` 和 `beliefDecision`。例外结果保留在本机台账中，排除在常规成败和回退统计之外。详见[下次使用程序时](INITIATIVE.md#下次使用程序时)。

另启用 `PA_BELIEF_INFLUENCE=1` 并通过本地接口绑定预测后，空闲整理会依据独立业务回单调整提示。普通读取只反映本次建议，查变化依据请用 `read({handle,includeBeliefs:true})`。详见[选择性遗忘与恢复](INITIATIVE.md#选择性遗忘与恢复)。

可另开 `PA_CROSS_TASK=1`，由可信本地调用方按需对照任务原文和早先判断。普通前台 `read` 可以看到仍有依据的 `pendingChecks`。这条路径不依赖预测绑定，不会自行启动模型或定时任务。详见[跨任务认知冲突核查](INITIATIVE.md#跨任务认知冲突核查)。

开发版另有[按预算检索与合并经验](KNOWLEDGE.md)的本地接口。用 `PA_INITIATIVE=1` 和 `PA_KNOWLEDGE=1` 显式启用后可分批同步，按需查找有直接依据的事实和已开启的程序判断。合成实验可单独使用临时 SQLite 库。

## 本机桥接与验证

```sh
node src/bridge/export.mjs --scope release --since-outcome-id 42 --db ./memory.sqlite
node src/bridge/promotions.mjs --workspace ./workspace --context staging
npm install
npm test
agy plugin validate --strict --json .
```

本机 `export.mjs` 保留 v1 程序、历史、执行回执及转录游标，含本机路径。`--since-outcome-id` 只筛选回执。两个导出入口均可用 `--purpose rsi` 获取限用途快照，省略转录游标、来源、会话值与反馈详情。RSI 应使用限用途快照，并按当前可见程序和版本更新缓存。请勿将本机快照发布到仓库。

`npm test` 使用离线夹具。`node --test experiments/agy-live.mjs` 会在临时库内用真实 agy 账户处理合成偏好和普通消息，消耗模型额度，包含完整 5 分钟等待。开发依赖仅用于上游 J2 测试。插件可独立运行。[架构与实验](./DESIGN.md) · [插件管理](https://antigravity.google/docs/marketplace/)
