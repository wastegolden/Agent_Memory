# PA · Memory

## 工作期间更新与休眠对照

开发版可选开关 `PA_WORK_SLEEP=1` 默认关闭。前台、整理器、Hook 和 Core Broker 共用 `PA_INITIATIVE=1`、同一明确范围与接收方。沿用 agy 的 daemon 采集。跨任务对照另需已有的 `PA_BELIEFS=1`、`PA_CROSS_TASK=1`、可用的时间预算和相应模型授权。此开关不修改授权，不另设定时器。

前台在 PreInvocation 遇到可核验的直接用户更新，如“更新指令：云馆副本存白格。”或“新增知识：云馆借用单在北台领取。”，可以提前发布采集边界。整理器仍需完成提交。此时未宣布前台空闲，普通整理、跨任务对照和自主重放继续等待。未识别成显式更新的对话沿用普通采集。更正、遗忘与撤权保留原处理顺序。

工作登记沿用 `long.put` 事实。一个对象的一个字段保留当前版本。使用下列标签时，需要一条获准的直接用户原文，主体和值须能逐字回查，原文上限 2048 字节。整理模型负责判断含义，存储层检查来源、权限、版本和原文。

| 标签 | 用途 |
| --- | --- |
| `work:instruction` | 用户确认的持续指令，临时例外不覆盖它 |
| `work:state` | 当前已生效的业务登记，撤回后不恢复前任 |
| `work:fact` | 已确认的工作知识 |
| `work:for:<类别>` | 附加的原文类别，限定可见材料。写入时将规范化的类别加入字段名，同名字段可以分别更新 |
| `work:alias` | 有直接更名登记的现名到旧名关系，例如“《微岚》正式更名为《湖上清晨》。”，主体为湖上清晨，值为微岚 |

根前台可调用 `work_read({subject:"云馆",task:"副本归档"})`。按当前有效版本读取已标记的事实，不等待精炼索引。未提交的明确更新返回 `MEMORY_PENDING`。单次查一个对象和一项决定，类别按原文字面匹配。共享要求保留，类别不清返回 `REFINE_QUERY`。旧名只追一跳，不转移旧指令或负责人。冲突、失效来源或超出每个对象 64 条的检查范围时返回 `RECHECK`。最多输出 16 项、8192 字节。未标记的旧档仍用原检索入口。该工具不能颁发权限。

空闲批次只比较已完成、可见的原始材料。新提交的同一范围、同一档案版本、同一依据指纹、相同被质疑原句和问题合并为一个待核项。每一份材料另留来源引用，重复提交不会给该问题提级。首份材料不可用时，最多回查最近 32 条其他引用。均不可用就不显示提示。按所选条目向前台提供有效疑问，不转交其他业务的原文。已存历史问题不自动迁移。

在 Memory 的整理器、前台 MCP 和需要联动的 Core 进程设置 `PA_INITIATIVE=1`。各进程共用绝对路径 `MEMORY_DATA_DIR`、`MEMORY_SCOPE`、`MEMORY_RECIPIENT`（local 或 cloud）和可选 `MEMORY_CONTEXT`。Core 的 `PA_MEMORY_PLUGIN_ROOT` 指向本目录。关闭开关时桥返回空列表、false 或 STALE，前台不提供新工具。开关不改变采集权限、模型授权或自动启动设置。

第 4 阶段的[知识检索和压缩](KNOWLEDGE.md)使用独立的按需接口和 `PA_KNOWLEDGE` 开关。它复用直接原件和程序信念的可见性检查，不需要先开启跨任务冲突核查。

### 空闲复查前筛选与疑问归组

开发版可另设 `PA_REVIEW_REUSE=1`，默认关闭。前台与整理端使用一致的设置。它依赖 `PA_INITIATIVE=1`、`PA_BELIEFS=1`、`PA_CROSS_TASK=1` 和 `PA_WORK_SLEEP=1`，沿用现有权限和预算。复用 Part 4 的分组边界函数，无须启动额外检索服务。

- 展示时，限定范围、接收方、情境、档案、版本、证据指纹和原文引句。只对有限的中文问法做归一化，如“请核查”前缀、部分询问许可的句型与明示时段的位置。同一组沿用首次出现的位置。读取时最多检查每组最近 32 条成员，并验证原件是否仍可用。原问题和证据保留，关闭此开关可查看原问法。历史问题不批量回填。
- 调用前，只识别带分隔符的特定单据头。单据种类、编号系列、正文、候选档案和独立性检查都要一致。上次完整复查必须给这组每份材料留下同一条可核验的疑问。首次、累计数量达到上次抽查量的两倍、依据变动或未能验证时重新送审。特批、撤销等内容不走复用。空答案不能让下一张新单据免审。
- 整批可复用就不预约模型。混合批只向模型展示其余输入。成功提交时复核前台、范围和来源，原子写入引用与计数。前台打断或旧批次失效不会消耗抽样次数。完全相同的原文仍采用已有的重复过滤，分组不会增加信念权重或创建任务。

## 最短联测路径

用两个独立批次的 owner 原文（`originKind: 'user_input'`），按实际的事件 ID 替换下列 `sourceIds`。可经整理器提交，或在临时库中用 `new CommitService(db, settings(env))` 提交。第一批保存有依据的事实，用可选字段 `verifyKey` 指定同一主体、同一情境下要等的另一条事实的键。

```js
{type:'long.put', id:'screen', expectedVersion:0, sourceIds:[1], kind:'fact',
 title:'续写显示停点', data:{subject:'续写实验', key:'屏幕停点', value:30}, verifyKey:'转录进度'}
```

这时没有唤醒。第二批提交独立的新证据。

```js
{type:'long.put', id:'transcript', expectedVersion:0, sourceIds:[2], kind:'fact',
 title:'续写转录进度', data:{subject:'续写实验', key:'转录进度', value:34}}
```

提交生效后可立即轮询 `src/bridge/prospective.mjs` 的同步函数 `listWakeCues(env)`，只返回 `[{cueId}]`。前台用只读 MCP `prospective_read({cueId})` 获取问题、目标与有权限的版本证据。无效线索返回 `{status:'NOT_FOUND'}`。

Core 需要区分复查来源时，可调用只读的 `listReviewCues(env)`。它按同样的权限和顺序列出全部可见、待处理的 `[{cueId,automatic}]`。程序成败冲突的 `automatic` 为 `true`，用户约定的事实核查为 `false`。查询不消耗线索，不创建或升级数据库。

核查完成后 Core 调用 `settleWakeCue(env, cueId, 'wait' | 'done')`，返回 `{status:'OK'}` 或 `{status:'STALE'}`。wait 消耗本次证据，例如读取 transcript v1 后以 expectedVersion 1 提交新值 35 才会得到新 ID。done 关闭本问题。修改或遗忘依据后旧线索失效。桥接不传正文。

展示暂存发现前调用同步函数 `isCueCurrent(env, cueId)`。待核查和已 done 的线索只在两份版本仍然有效、对当前范围及接收方可见时返回 true。已 wait 的线索返回 false。

## 整理器自然语言示例

先在前台说「请记住，风铃画册的封面主题色是青色。等我以后提供风铃画册的印刷打样色时，请核对这两种颜色是否一致。」整理器应写入主体“风铃画册”、键“封面主题色”、值“青色”，并设置 `verifyKey: '印刷打样色'`。等这批提交后再说「请记住，风铃画册的印刷打样色是蓝色。」第二条使用同一个主体和键“印刷打样色”，无需再次提出核查要求。

若要取消，请说「保留风铃画册的封面主题色，撤销与印刷打样色的核对约定」。整理器读取原事实详情后提交 `{type:'verify.cancel', id:'cover', expectedVersion:1, sourceIds:[3]}`，使用实际的原事实 ID、版本和本轮证据。取消后原值和版本不变。

整理器依赖模型从原文提取字段。主体和键按 NFKC、去首尾空白和小写匹配，情境须相同。同一原文的拆分、重复归纳相同值、旧观察、模型输出都不会触发。原事实修订后如仍有明确核查约定，需要在新版本上重新指定 `verifyKey`。前台只允许获准根会话读取。宿主传入 `PA_INITIATIVE_SILENT=1` 时，本轮检索不记录使用，拒绝提交采用和执行回报。

静默核查子进程需把这两个开关也传给 Stop Hook。Stop 按会话、文件代次和字节终点标记本轮，消费时从该段最后一个完整 `PA_WAKE` 控制帧起跳过模型输出，遇到显式用户输入或本段终点即结束。控制帧、静默输出都推进游标。相邻普通唤醒的回复和用户原话正常保留。未能定位控制帧时保留原始消息，不按回答内容猜测。

## 查阅记忆用途与使用效果

下面的命令在插件根目录运行，使用上述环境和已有的隔离库。查阅和单次复查均可独立使用，无需启动 Core 或连接模型。

```sh
node src/organizer/maintenance.mjs --inspect screen
node src/organizer/maintenance.mjs --inspect todo --kind short
node src/organizer/maintenance.mjs --inspect resume --version 2 --run attempt-01
node src/organizer/maintenance.mjs --review idle
node src/organizer/maintenance.mjs --review sleep
```

- `short.put`、`long.put`、`short.promote` 可在操作顶层带 `purpose`，限 120 字符内的用户原文片段。只保存引用的 owner 输入中可原样核实的片段及事件 ID。缺失则为 null。查阅区分累计来源 `sourceEvents` 和本版直接来源 `directEvents`。
- 前台对同一次尝试沿用同一 `runId`，依次调用 `search`、`read`，实际采用后调 `report_use`，程序执行后调 `report_outcome`。查阅按会话、任务、记忆及版本关联最近 20 次尝试。每次显示最多 8 组匹配线索，每组最多 4 个实际命中的短词和是否包含完整检索词。不会另存整段查询。没有结果回报时 `outcome` 保持 null。
- `runRef` 区分不同会话中的同名任务，本地接收方另可见 `runId`。查阅不输出原会话 ID、原始消息或执行反馈自由文本。只有程序支持按历史版本查阅，当前记录也必须可见。短期事项只查当前有效版本的用途和来源。

## 空闲与睡眠整理

新提交和实际使用把当前版本列入待复查集合。优先级从高到低为成败切换（4）、失败或回退（3）、采用或成功回报（2）、新资料（1）。同一程序版本最近两次已打开、具有独立运行 ID 的 owner 有效回报在 `ok` 与 `failed` 之间切换时优先复查。已关闭的问题不再提级。这个排序只决定先看哪条，核查仍按最近 16 条有效回报判断。

空闲每轮最多 4 条，睡眠每轮最多 16 条。前台忙或有待消费输入时让路。复查只写关联、问题和进度，可以没有产出。处理过的版本等新材料或新使用回报才会再次入选。

- `same_subject` 表示相同主体和情境，`co_used` 表示同一会话同一次尝试中实际共同采用。两端都绑定版本，过期、更正或遗忘后不再显示旧关联。
- 同一程序版本最近 16 条已打开、有运行 ID 的 owner 回报中同时出现成功和失败时，复查可生成核查问题。前台可见相应回报编号、状态和失败步骤。仅凭结果无法判断成因或适用条件时，按 `suggestedOutcome: 'wait'` 等待新证据。新增独立回报后可再次唤醒，done 后该版关闭。单次失败只提高复查优先级。
- 现有 daemon 有空时执行自动复查。距本范围最近用户输入入队至少 5 分钟，白天两轮至少相隔 60 分钟，本机时间 02:00 至 06:00 每晚最多一次睡眠复查。`--review auto` 按同样条件检查一次。`--review idle`、`--review sleep` 和 daemon 的 `--once` 可直接跑一轮，仍遵守前台和输入优先。没有新增定时器，整理器未运行时可用手动入口。

首次启用并发生写入时在 v7 库内增建附表。旧回执、授权、历史和队列保持原样，旧检索的匹配词留空。桥和只读查阅不会初始化数据库。

## 只读查证实验

给 Broker 和 Memory MCP 额外设置 `PA_EVIDENCE_PROBE=1`。仅在已启用自主接续的静默核查中生效。运行流程时，要把确实采用的数值事实和流程关联到同一会话的同一个 `runId`，在执行回报前完成 `read` 和 `report_use`。每个事实需要有用户输入来源。使用同一主体和情境，保留原有可见范围。旧回报缺少这些资料时，问题仍可等待新证据。

1. `prospective_read({cueId})` 返回触发问题的两份回报。具备可查字段时，另给出 `probe.fields`，不展示数值和额外样本。
2. 前台选择条件，调用 `prospective_read({cueId,left:"实测项数",relation:"eq",right:"期望项数"})`。预测为条件成立时成功，否则失败。支持 `eq`、`ne`、`lt`、`le`、`gt`、`ge`。每个静默 MCP 进程对同一线索处理一次比较。
3. 查询截至触发时该流程版本最近 16 次有效回报，每次取最多 16 条仍可见的数值记录。比较同一主体和情境下唯一匹配的两个字段。来源事件有重叠的记录不重复计入。结果列出回报编号、引用的事实版本、预测和实际结果。反例记为 `counterexample`。全部可比、匹配且有额外来源时记为 `consistent`。证据不足记为 `insufficient`。不同来源不保证统计独立。
4. 反例可以附上 `lead.subject` 和对应的失败步骤。按主体查询 `search`，选择能核对该步骤的原始记录后 `read`。检索结果仅作证据。原始记录可能不存在。静默轮不会新增采用记录、执行回报或来源事实。

提交预测时，若截至触发时还有更早的有效回报，返回 `probe.windowLimited: true` 并在 `target` 提醒查证范围仅限最近 16 次。第 17 条只用于判断是否截断，不读取它的数值，不计入 `missing`，也不写入信念。字段不足时仍为 `insufficient`。窗口内样本相符不能排除更早的反例。未截断时省略该标记。

## 跨会话信念

给 Core、前台 Memory MCP 和查阅命令同时设置 `PA_INITIATIVE=1`、`PA_BELIEFS=1`。首次核查同版程序时可配合上面的数值预测。比较后，`prospective_read` 给出本轮可引用的 `runs: [{reportId,status,subject}]`。主体取自这次运行实际采用的可见数值记录，缺失或有歧义时为 `null`。

- 用 `search` 和 `read` 核查原始资料。Memory 在同一 SQLite 库的附表记录本会话看到的回报和指标版本。实际打开的同主体、同情境、有独立用户来源的资料才关联到回报。只搜索不会记为已读。
- 在 `pa_commit` 的 `initiative/finish` 中提交 `belief`。用 `claim` 写出可检验的成功条件，`applicability` 写适用范围，`verdict` 取 `refuted`、`consistent` 或 `insufficient`。`supports` 和 `refutes` 分别列出支持和反驳命题的本轮整数回报 ID。被推翻时可另填 `revision`。修订始终是候选，不会改写程序或事实。
- 还值得用独立证据验证时选 `wait`，填写下一问 `question`。新回报经原有复查触发后，前台原样沿用 `belief.claim`，按 `runs` 逐条核查从上次检查到本次触发间的新增有效回报，跳过首次数字预测。核查完成可选 `done` 并省略问题，关闭该版本的核查。

桥导出 `supportsBeliefs = true`。Core 用绑定的前台会话 ID 调用 `settleWakeCue(env,cueId,outcome,belief,sessionId)`。写入和结算一同成功才返回 `{status:'OK',beliefSaved:true}`。无关回报、无对应查阅记录或参数错误返回 `INVALID_ARGUMENT`，依据失效返回 `STALE`，均不消耗有效线索。

普通前台 owner 可用 `search` 找到当前版程序，再调 `read({handle,includeBeliefs:true})` 查阅顶层 `beliefHistory`。无需活动线索，省略 `runId` 即可只读回顾。默认读取不带历史。本地也可运行 `node src/organizer/maintenance.mjs --inspect <程序ID>`。

`previousId` 串联各轮，`evidence[].metrics` 和 `evidence[].opened` 分别记录指标及独立原件的版本。候选初始为 `pending`，复核后 `candidate.status` 显示该轮判断，`reviewedBy` 指向复核记录。依据过期、更正、遗忘或无权读取时，相关判断和依赖它的后续判断不再可见。

每次复查会将被引用的 ID 去重，按当前范围批量取版本、状态、情境、有效期和用途，沿用普通读取的可见性判断。每次重新核验，不跨调用缓存。完整历史的读取量仍随有效引用数增长。自动归档和按新情境唤醒目前只做离线评估。

## 下次使用程序时

同时打开上述两个开关后，非静默前台 owner 调用 `read({handle,runId})` 读取当前版程序时，顶层可带 `beliefHint`。它只给出最新判断的 `id`、`claim`、`applicability`、`verdict`。若有修订，另附 `candidate: {claim,status:"pending"}`。先对照当前输入和适用范围，候选仍需独立核查。提示不改变程序、事实或操作权限。

只在同一作用域、接收方和情境下提供提示。最新判断或依赖的依据失效、无权读取，或完整提示超过 2048 个 UTF-8 字节时，整条省略，不截断条件，也不回退到旧判断。仍可用 `includeBeliefs:true` 查阅获准历史。省略 `runId` 的只读回顾不能作为本次采用的凭据。

带 `runId` 且返回提示时，顶层另带 `beliefUseGuide`，不计入提示的字节上限。判断实际影响本次建议或选择时，在第一次 `report_use` 一并登记，即使执行结果尚未知。只用了程序时沿用 `report_use({handle,runId})`，仅浏览则不报。例如，本次对照了候选，随后执行成功，可依次调用

```js
const {beliefHint} = await read({handle,runId})
await report_use({handle,runId,beliefId:beliefHint.id,beliefDecision:"checked"})
// 仅在实际执行并确认成功后回报
await report_outcome({handle,runId,status:"ok"})
```

| beliefDecision | 含义 |
| --- | --- |
| `applied` | 采用有支持的判断。只接受 `consistent`。 |
| `checked` | 参考或核对，包括待验证的候选。不会把候选标为已证实。 |
| `exception` | 本次有明确限制改变了选择时，最终建议须服从限制，登记为例外。真实成败或回退仍入账，排除在普通读取的 `lastOutcome`、`recentFailures`、回退资格、整理器成败摘要和后续核查样本之外。 |

显式选择绑定同一会话、句柄、程序版本和 `runId`。每个句柄保留最近 32 次不同运行的提示读取凭据。丢失凭据时会返回 `READ_REQUIRED`，可用该 `runId` 重读。判断更新或依据失效时会返回 `STALE_EVIDENCE`，应重新核对。重复同一回执幂等，改报或事后补标返回 `RUN_CONFLICT`。更正、遗忘或撤权待处理时仍遵守 `MEMORY_PENDING`。

断线后，在原会话沿用原 `runId` 重新 `search`、`read`，核对程序版本和判断 ID 一致，再用新句柄登记迟到的回单。已写入的普通使用或成败不能事后补标为一次信念选择。

本机用 `node src/organizer/maintenance.mjs --inspect <程序ID> --run <运行ID>` 核对。同一条 `runs[]` 下，`beliefUse` 给出仍可见的 `beliefId` 和 `beliefDecision`，`outcome` 给出执行回报，未回报时为 `null`。声明采用不会增加信念支持，也不会自己触发下一轮核查。只有已打开且实际回报的独立运行才可能成为下一轮样本。

## 选择性遗忘与恢复

实验默认关闭。给前台、整理器和本机查阅命令同时设置 `PA_INITIATIVE=1`、`PA_BELIEFS=1`、`PA_BELIEF_INFLUENCE=1`。使用相同的库、范围、接收方和情境。这里只暂停一条判断对新任务的影响。程序步骤、硬约束和授权保持原样。明确更正、遗忘、撤权仍按原流程优先处理。

### 绑定并提交实际回单

1. 在可信本地代码中，核对当前 owner 程序最新、可见、已有支持的判断。将其适用条件与可观察结果绑定一次。下例的 ID 和版本应取自实际读取。条件是精确匹配的字符串，`expected` 可为 `ok` 或 `failed`。重复绑定同样的内容不重置进度。

```js
import {bindBeliefPrediction, submitBeliefReceipt} from './src/bridge/influence.mjs'

const binding = {procedureId:'handover', version:1, beliefId:7,
  condition:'一号库-早班', expected:'ok'}
const bound = bindBeliefPrediction(process.env,binding)
```

2. 每次真实复测使用一条直接 owner 用户输入的 JSON 原件。将其完整对象原样保存在一个单独的 `fact.data.value`，只引用该事件。以下是示例原件，发生时间应取业务记录的实际时间。

```json
{"receiptId":"H-003","condition":"一号库-早班","actual":"failed","occurredAt":"2026-12-10T08:15:00+08:00"}
```

3. 整理完成后，本地调用方提交该事实的 ID 和版本。接口只接收引用，前台没有改变作用状态的工具。

```js
const queued = submitBeliefReceipt(process.env,{beliefId:7,factId:'receipt-h003',version:1})
```

两个同步调用成功均返回 `status:"OK"`。回单成功只表示排队。可忽略的重复、转发、例外和其他条件返回 `IGNORED`。无可核验原件、版本或权限失效时返回 `STALE`。前台忙时绑定让路，紧急请求待处理时两者都会暂停。测试可传第三个参数 `{now}`，单位毫秒。

- 单号和条件各最多 256 个 UTF-8 字节。单号按 NFKC 和小写去重。同一判断下，同一单号、来源事件或事实 ID 只能计一次。原件可带布尔值 `exception` 或 `forwarded`，为真时排除。转述、引用、模型输出、与原件不符的值及多来源事实不作独立回单。
- 原件须在绑定后采集，`occurredAt` 须带时区，晚于绑定和已处理的最近业务时间，不得晚于提交时钟或已有的原件收件时间 `observedAt`。晚到的记录按原发生时间处理。上报顺序或回顾时间不会把历史事件变成新证据。
- 沿用既有空闲和睡眠入口，单次分别至多核对 4 和 16 张待查回单。可运行 `node src/organizer/maintenance.mjs --review idle` 或 `--review sleep`。发布前若前台回来，整轮回滚。无新回单时，时间经过、反复读取、`report_use` 和普通执行结果都不会推进作用期。

### 读取、采用和追溯

| 作用状态 | 触发条件和前台行为 |
| --- | --- |
| `active` | 初始状态。普通提示带条件和预测。先满足本次明确限制，再权衡代价及可逆性。 |
| `check` | 出现一份独立反证，或暂停后首次获得支持。提示说明存疑原因，须独立核对。显式选择只允许 `checked` 或 `exception`。 |
| `dormant` | 连续两份独立反证。普通读取撤下提示和理由，程序仍可用。首次新支持回到核对，连续两次支持才恢复。 |

两次是实验阈值。核对或暂停期间，普通读取只统计该判断的 `throughReportId` 之后的常规执行回报。没有新的当前版回报时，`lastOutcome`、`recentFailures` 和 `fallbackVersion` 仍为 `null`。新失败照常显示，旧版本的回退资格也只参考这条边界之后的结果。例外仍然排除。执行回报本身不会恢复判断。

依据失效时按保守方向处理，不跳过失效记录来重新采信旧判断。临时例外只影响当次选择。每次纳入新回单都推进 `influenceRevision`，初始为 0。即使后来恢复为同样状态，旧读取凭据仍须重读。成功的显式选择会在 `runs[].beliefUse.influenceRevision` 留下当时的修订号。旧记录保持原形，迟到的结果仍绑定最初的运行。

普通程序读取的 `historyGuide` 不透露是否存在历史。缺少提示不能证明以前从未发生过某件事。追溯时用同一 `handle` 调 `read({handle,includeBeliefs:true})`，或在本机运行 `node src/organizer/maintenance.mjs --inspect handover`。顶层 `beliefInfluence` 展示绑定条件、预期、状态、原因、重查条件和最近 8 张可核验明细的窗口。`lastRelease` 单独记录最近一次真正退出时的两张触发单及原因，后续回单不会挤走它。任一触发原件失效或撤回时整组隐藏。

这版依靠可信调用方核对命题与条件的对应关系，原件应由业务侧如实标注例外和转发。插件校验来源、单号、时间和版本，无法识别人为换单号并伪造为全新原件的内容。

## 跨任务认知冲突核查

默认关闭。在普通整理、前台和可信本地调用方使用相同的库、范围、接收方与情境，开启 `PA_INITIATIVE=1`、`PA_BELIEFS=1` 和 `PA_CROSS_TASK=1`。无需 `verifyKey` 或预测绑定。同步本地接口由调用方选择模型和调用时机。使用 Part 5 的 Core Broker 时，另见下文的预算与云端授权条件。

### 模型看到的两份材料

- `tasks` 每批最多 12 条 `{eventId,text}`。来自普通整理已提交、跨任务核查尚未处理的直接 owner 自然语言原文。Stop 后提交空 `operations` 也可使用。每条最多 4096 个 UTF-8 字节。排除控制帧、模型输出、附带引用的消息、结构化回单和紧急更正或撤权指令。
- `judgments` 每批最多 24 条 `{key,kind,text}`，单条最多 2048 个 UTF-8 字节。`fact` 要求当前事实有唯一直接 owner 来源，且非空字符串 `data.value` 原样出现在原文中。返回该原件全文。`belief` 来自当前程序最新可见的 `consistent` 判断，给出命题和适用范围。若启用了作用期，已暂停的判断不进入池。两类各取最近至多 48 个候选，超长材料整条省略。
- 可见候选超过 24 条时保留前 18 条，其余 6 个位置参考本批任务原文与判断正文、已有检索词的重合程度，较少见的词权重更高。入选后仍按原顺序列出，不输出检索分数或配对，不写召回、采用或学习记录。未溢出时保持原顺序。
- 两份列表没有预设配对或答案。请模型把材料视为引用数据，自行选择需要复核的新旧两端，说明疑点和下一步该查什么。可以没有发现。语义上的冲突、普通差异和一次性例外仍需判断。

### 调用与核对

下例的 `review` 由本地调用方提供，仅向获准模型交付两份材料。不要把环境变量、库路径或其他会话记录交给模型。

```js
import {pullCrossTask, submitCrossTask, inspectCrossTask} from './src/bridge/cross-task.mjs'

const batch = pullCrossTask(process.env)
if (batch.status === 'OK') {
  const findings = await review({tasks:batch.tasks, judgments:batch.judgments})
  const result = submitCrossTask(process.env,{batchId:batch.batchId,findings})
}
const audit = inspectCrossTask(process.env)
```

`findings` 为 0 至 12 条 `{eventId,key,taskQuote,judgmentQuote,reason,question}`。编号和键须来自本批。两个引文必须分别是对应文本的连续原句。四个文本字段各 1 至 320 个 Unicode 字符。新任务须晚于旧判断来源，同源、重复引文材料和同一批内重复配对会被排除。新旧两端都有原始时间时也校验先后。

同一范围、接收方、情境重复领取返回仍有效的同一批。成功提交会在同一事务内保存发现，并标记整批任务已检查，空数组也会结算。规范化后相同的任务原文不重复投递。`INVALID_ARGUMENT` 可修正后重交，`STALE` 应重新领取。前台活动或普通队列尚未处理时返回 `BUSY`，紧急更正、遗忘或撤权待处理时返回 `MEMORY_PENDING`。每次最多检查 128 个输入候选。`IDLE` 附带 `more:true` 时仍有下一页可查。

首次开启可以查看之前已经普通整理的任务。旧数据没有任务版本关联，只有默认情境且提交回执能证明该批是空操作的原话可用。开启后保存任务对应的记录版本。提交和回顾时重新验证两端原件、版本、权限、有效期和情境。原件清除、版本更改或失去权限后相关发现隐藏。

普通前台 owner 读取相应当前版程序或事实时，`pendingChecks` 从最近 12 条中最多返回 3 条有效发现。`inspectCrossTask` 只读检查本范围最近 48 条，最多展示 24 条仍有效的发现。可按 `checkId`、`recordId`、`version`、`eventId`、`sourceIds` 和可选的 `beliefId` 核对原文与依据。发现保持 `state:"pending"`，不改写事实或信念，不记为执行结果，也不触发自动唤醒。

## 与 Core 分时运行

`src/bridge/prospective.mjs` 的 `tryReserveReview(env)` 要求 `PA_INITIATIVE=1`、显式范围以及已初始化的 v7 库。遇到 `BUSY`、`MEMORY_PENDING`、`NOT_FOUND`、`DISABLED` 就让路。返回 `{status:'OK',release}` 后，在传输结束的 `finally` 调用 `release()`。作用域内只有一个核查占位，租期 120 秒，每 30 秒尝试续租。普通整理、重放和空闲写入等待，前台访问和紧急更正通道继续工作。核查期间不持有数据库写事务。

`src/bridge/idle-turn.mjs` 的 `runIdleTurn` 由前台 Broker 在明确空闲且自动核查有预算时调用。使用 `PA_REVIEW_SECONDS_PER_HOUR` 控制自动核查的平均时间。选择 `PA_KNOWLEDGE=1` 可增量同步最多 64 项。另启用跨任务核查时，每次至多领取一批。生产调用只在 agy 整理模式、`MEMORY_ALLOW_CLOUD=1`、明确范围及云端接收方下发起。会为已获云端使用许可的任务和判断消耗订阅额度。旧任务在首次启用时也可能入选。中断或无效答复不提交。提交前重新核验前台状态和证据版本。

启用 `PA_INITIATIVE=1`、`PA_KNOWLEDGE=1` 并明确 `MEMORY_SCOPE` 后，普通 owner 前台可按需调用 `knowledge_search({text})`。按照当前接收方与分区返回语义归组卡片。默认最多 6 张，卡片数组最多 4096 字节。未同步时返回 `NOT_INDEXED`。申请原件与使用回执仍走 `search`、`read` 和 `report_use`。假设凭据保留在本机。
