# 第 4 阶段 · 按预算检索和合并经验

## 4.5 按条款复核经验假设

沿用 4.4 的本地接口、权限和开关。每组包含 1 至 8 条可独立使用的假设。每条都显式填写 `claim`、`scope`、`limits`、`supports`，没有已知局限时传 `limits:''`。`counterexamples` 可省略。每条至少引用两份独立支持材料，同一条内不能重复计数，条款之间可以共享原件。注意事项所依赖的材料也要列在对应条款的引用中。

```js
import {pinPatternParts, checkPatternParts} from './src/bridge/patterns.mjs'

const saved = pinPatternParts(env,[first,second])
if (saved.status === 'OK') {
  const ticket = JSON.parse(JSON.stringify(saved.ticket))
  const result = checkPatternParts(env,ticket)
  if (result.status === 'OK') {
    const [firstView,secondView] = result.parts
  }
}
```

整组在同一事务内签发，任一条未通过则不保存。成功返回 `{status:'OK',ticket}`。请将 `ticket` 作为整体保存、传回。它封装了有序的条款、引用和各条签发时的依据摘要。库中只保留编号、整组摘要和本地校验所需的密钥，不另存假设正文或原件副本。同一组原样重复签发会复用凭据。复制或迁移数据库到其他路径后须重新签发。

复核先鉴别整组内容和授权，再在同一快照下逐条重读。复核不写库。返回 `{status:'OK',parts}` 时，数组与输入等长且同序，有效项为 4.4 的完整 `checkPattern` 视图，失效项为 `null`。共享同一份失效依据的所有条款一同失效，包括把它列作反例或局限依据的条款。全部失效返回 `STALE`。篡改或拼接凭据、跨库、跨授权或跨情境均不得读取任何条款，修改已失效的成员也会导致整组拒用。`BUSY` 和 `MEMORY_PENDING` 仍对整组生效。

例如第二条的专属反例过期，三条结果会保留为 `[第一条视图,null,第三条视图]`。若第一条也引用了该反例，则只保留第三条。调用方负责业务分区和依赖判断。修订时保留仍适用的条款输入，替换受影响的输入和引用，然后重新签发整组。旧凭据不会自动指向新版本。凭据只证明已列材料仍可引用，不能证明注意事项已穷尽或条款适用于新任务。

## 4.4 经验假设凭据

仅在可信本机进程显式设置 `PA_INITIATIVE=1`、`PA_KNOWLEDGE=1`、`PA_PATTERNS=1` 和 `MEMORY_SCOPE` 后使用。沿用 `MEMORY_DATA_DIR`、`MEMORY_RECIPIENT` 与可选 `MEMORY_CONTEXT`。不依赖同义归组、信念或提前建索引。以下两个接口均为同步调用。

```js
import {pinPattern, checkPattern} from './src/bridge/patterns.mjs'

const result = pinPattern(env,{
  claim, scope, limits,
  supports:[{id:'a',version:1},{id:'b',version:1}],
  counterexamples:[{id:'c',version:1}]
})
if (result.status === 'OK') {
  const ticket = JSON.parse(JSON.stringify(result.ticket))
  const view = checkPattern(env,ticket)
}
```

`claim` 为假设，`scope` 为假设适用范围，不能替代工作区的 `MEMORY_SCOPE`。`limits` 为已知局限。均用中文短句，每项最多 320 个 Unicode 字符，`limits` 可省略或传空串。`supports` 需 2 至 12 条，`counterexamples` 可省略或给 0 至 12 条。引用仅含 `id,version`，指向当前可读的长期事实。各事实须能回溯到单条 owner 直接输入，事实值须为原文中的逐字字符串。沿用知识检索的原件上限，每条原文不超过 2048 个 UTF-8 字节。

签发返回 `{status:'OK',ticket:{id,claim,scope,limits,supports,counterexamples}}`。凭据含假设正文，只交给可信本机调用方保存。库中只留随机编号和绑定摘要，重复签发相同内容与依据复用编号。校验绑定当前库、工作区、接收方、情境、假设原文、两组引用及顺序、来源和原件内容。更正、遗忘、撤权或过期只要影响任一依据，整张凭据即不可用。若需用新的材料或修订假设，重新调用 `pinPattern`。

复核返回 `{status:'OK',kind:'hypothesis',claim,scope,limits,supports,counterexamples}`。两组引用都补上 `sourceId` 和逐字引文 `text`。如果该事实只引用了原件的一段，会标记 `excerpt:true`，避免带出同一消息中的其他内容。节选可能缺少上下文。来源按原始采集事件区分，一条消息即使生成多个事实也不能重复计数或同时充当正反证。不同事件是否真正独立仍需另行判断。

`OK` 只表示所引材料此刻可用。接口不判断真假，不生成事实、指令、任务或授权。后来增加的独立材料不会自动改写或否决原凭据，调用方在迁移经验前仍需检查新反例和本次任务的具体限制。

参数不合法或来源重复返回 `INVALID_ARGUMENT`，凭据不匹配、版本过期或原件不可用返回 `STALE`。两次调用都遵守 `DISABLED`、`NOT_FOUND`、`BUSY` 和 `MEMORY_PENDING`。失败时不返回假设或证据正文。

## 4.2 / 4.3 同义归组接口

开发版新增可选模式 `semantic`。接口均从 `src/bridge/knowledge.mjs` 导入，使用 Node 24 自带的 SQLite，同步执行。隔离库沿用 `const index = createKnowledgeIndex(db)` 和 `index.upsert(rows)`。可信调用方独立核实组内任意两条都同义后，提交一组或多组明确的原件版本。

```js
const groups = [[{id:'r1',version:1},{id:'r3',version:1}]]
const receipt = index.group(groups)
const result = index.query(text,{mode:'semantic',maxTerms:12,maxCandidates:64,maxCards:6,maxBytes:4096})
// 真实 Memory 先 syncKnowledge(env)，用该分区核过的真实引用组成 liveGroups
const saved = groupKnowledge(env,liveGroups)
const found = searchKnowledge(env,text,{mode:'semantic'})
```

`groups` 每次最多 32 组，每组 2 至 64 个不同原件，合计最多 256 个引用。可传 `indexed` 卡片中的完整引用。真实程序判断还须附 `beliefId`。同一程序可能在不换版本时修订判断。不能仅凭程序版本沿用原确认。

返回 `{status:'OK',grouped,unchanged}`，分别统计新建和重复的组数。分批追加互不重叠的组，整批原子生效。空数组不做变更。参数、分组边界或交叉成员错误返回 `INVALID_ARGUMENT`，过期或不可见的引用返回 `STALE`。真实库还沿用同步时的开关、分区和忙碌状态。

### 归组边界和失效

- 主体、键、种类、条件、例外标记及有效期必须逐项一致。真实事实只有显式归类后才可用相同的分类键代替各自的单号。已分类与未分类的记录分开。调用方负责核实具体含义，特别是数字、否定、方向和正文中的适用条件。仅凭归组接口无法识别含义相反的两段文字。
- 原文、标签或模型建议本身均无权建立同义关系。确认了 A、B 后，不会因另一次 B、C 提议推导出 A、C。未获确认的同文副本继续独立走精确归组。原件、原版本时间和其他四种模式均保持不变。
- 若原件无误而同义判断有误，用 `index.ungroup(groups)` 或 `ungroupKnowledge(env,groups)` 撤回确认。提交当前整组的版本清单，不能拿一部分引用拆掉其他组。返回 `{status:'OK',ungrouped,unchanged}`。重复撤回已解散的组不会写入新记录。原文相同的副本仍按精确归组处理。
- 更正、删除或换版只移出失效成员。原来已逐对核过的其他版本仍可组成子集，剩余不足两份时恢复单条显示。新版本独立检索，重提旧版本返回 `STALE`。例如 10 份改写中有 1 份更新，余下 9 份继续共用一个位置，更正稿有自己的位置，不改业务发生时间。
- 在真实库，读取时逐份校验版本、权限、依据和有效期。失效原件不贡献正文、检索词、引用或计数。无新版本的撤权可再用 `syncKnowledge(env,{refresh:true})` 分批清理旧索引。未同步的新措辞和新冲突需等索引跟进才可查到。

### 如何读卡片

`semantic` 在候选名额前归组，输出仍为 `{status,cards,stats}`。组内任一已索引的说法均可检索，卡片取已核过的较新原句。单个查询词按组内最高匹配权重计一次。重复次数不给陈述加分，不表决真伪。

同义卡的 `memberCount` 表示符合条件的原件数，`sourceCount` 表示其中非空且不同的来源标识数，`refs` 最多给 3 份不同来源的样本。10 份同源转述计 10 份原件、1 个来源，10 份不同来源的记录计 10 个来源。要核对逐份原件，保留调用方确认的版本清单并用 `indexed` 回查。

隔离库使用写入时维护的组内统计。真实库的逐份验证也占用 `maxCandidates`，先为其他命中保留名额，再检查组内其余原件。预算不足时只统计此次核过的可见子集。只查到一条时按单条显示，不附 `memberCount`。已独立成组的同文副本如果还有未确认成员，隔离库单独核对其中最近 64 条未归组来源引用。旧版索引首次写入会增加可选检索索引，无需重分词。

## 五种对照

调用方提供工作单原文。插件不启动模型、不安排定时任务、不改前台 MCP 的日常召回。

| `mode` | 候选来源 | 卡片 |
| --- | --- | --- |
| `recent` | 最新一批记录 | 有词命中的原件 |
| `indexed`（默认） | 在所有已索引版本中用倒排表找原件 | 逐条显示 |
| `compact` | 与 `indexed` 完全相同 | 在已取出的候选中合并同一说法 |
| `diverse` | 每种说法先取一个代表，避免重复项挤掉其他说法 | 合并同一说法，保留可核对的来源 |
| `semantic` | 已确认的不同措辞共用一个位置，其余用精确归组 | 可信调用方核过的同义集合和独立原件 |

默认 `{maxTerms:12,maxCandidates:64,maxCards:6,maxBytes:4096}`，上限依次为 32、256、24、32768。各参数都是正整数，字节预算至少为 2。返回 `{status:'OK',cards,stats}`。卡片只有在 `Buffer.byteLength(JSON.stringify(cards))` 不超预算时才会加入。优先保留不同说法的首条引用，再补充同类引用。整张放不下就跳过，保留完整条件。

`stats.terms` 是选中的查询词数，`postings` 是倒排召回的编号数，`candidates` 是取回的记录数，`matched` 是可见且命中的记录数（同义集合按组计），`cards` 和 `bytes` 是最终卡数和 UTF-8 字节数。计数不含整个响应的 JSON 外壳。相同上限约束候选和交给模型的材料，实际耗时、磁盘读数、离线核实费用和模型 token 数仍需分别测量。

沿用中文分词和大小写归一化，单条资料最多索引 64 个不同词。查询优先选多字词，稀有命中词先分配候选份额，主体、键和条件匹配的权重高于正文。同分取较新者。根据倒排编号按 SQLite 主键取回候选，查询不遍历整库。高频同义词、未入索引的长文尾部或被预算挤掉的资料可能漏召回。空结果只能说明本次没有找到。

## 隔离实验

```js
import { DatabaseSync } from 'node:sqlite'
import { createKnowledgeIndex } from './src/bridge/knowledge.mjs'

const db = new DatabaseSync(':memory:')
const index = createKnowledgeIndex(db)
index.upsert([
  {id:'r1',version:1,subject:'借还处',key:'通行',text:'出示借阅卡。',
   sourceId:'ticket-1',condition:'日间',observedAt:'2026-05-21T10:00:00Z'},
  {id:'r2',version:1,subject:'借还处',key:'通行',text:'改走侧门。',
   sourceId:'ticket-2',condition:'日间',exception:true,observedAt:'2026-06-01T10:00:00Z'},
  {id:'r3',version:1,subject:'借还处',key:'通行',text:'请出示借阅卡。',
   sourceId:'ticket-3',condition:'日间',observedAt:'2026-06-02T10:00:00Z'}
])
index.group([[{id:'r1',version:1},{id:'r3',version:1}]])
for (const mode of ['recent','indexed','compact','diverse','semantic']) {
  const {cards,stats} = index.query('到借还处怎么通行？',{mode})
  console.log(mode,cards,stats)
}
index.remove('r1',1)
db.close()
```

仅向此接口传入调用方自有的隔离库和允许在该库保存的资料。它会保存正文，无需任何 Memory 开关。使用稳定的字符串 `id`、正整数 `version`、ISO 时间 `observedAt`，可选 `validFrom` 和 `validUntil` 规定左闭右开的有效期。相同原件的转述须复用同一 `sourceId`。缺失来源不计入来源数。可按 128 行一批调用 `upsert`，每批原子写入，只维护受影响的词项、分组和样本。`indexed/unchanged/stale` 分别统计更新、重复和冲突。删除后保留版本号，低版和同版不能写回。较早实验库升级时，用原批次再次 `upsert` 补齐分组索引。

精确合并要求种类、主体、键、正文、条件、例外标记和有效期完全相同。不同陈述或相反结果分开保留。每卡最多 3 条 `refs`，含 `id,version,sourceId,observedAt`。`sourceCount` 代表不同来源标识数。普通合并仅统计候选内来源。隔离库的 `diverse` 在写入时维护分组来源总数和每个来源的最新样本，因此也能统计候选窗之外的重复原件。数量不能证明说法正确，也不证明不同编号背后确实有独立事件。

## 真实 Memory 的按需接口

用可信本地进程设置 `PA_INITIATIVE=1`、`PA_KNOWLEDGE=1` 和明确的 `MEMORY_SCOPE`，沿用原有的 `MEMORY_DATA_DIR`、`MEMORY_RECIPIENT` 和可选 `MEMORY_CONTEXT`。需要程序判断时再开 `PA_BELIEFS=1`，按前台设置保持 `PA_BELIEF_INFLUENCE` 一致。不同范围、目的、情境和信念开关使用各自的索引。

```js
import { syncKnowledge, searchKnowledge } from './src/bridge/knowledge.mjs'

const batch = syncKnowledge(process.env,{limit:64})
if (batch.status === 'OK' && !batch.more) {
  const result = searchKnowledge(process.env,'到借还处怎么通行？',{mode:'diverse'})
  console.log(result)
}
```

每次同步处理最多 `limit` 条，默认 64，允许 1 至 256。返回 `{status:'OK',processed,indexed,removed,more}`。首次按主键分页，之后按长期变更和新信念增量跟进。`more:true` 时下次空闲继续调用。若权限、时间窗口或判断作用期变化没有产生新版本，用 `refresh:true` 重新开始分页核对一次，后续页去掉该参数。过期或撤销立即在查询时过滤，无需等待重建。

未启用返回 `DISABLED`，库不存在或版本不符返回 `NOT_FOUND`，尚未同步的分区返回 `NOT_INDEXED`。前台活跃或整理尚未完成时同步让路并返回 `BUSY`。更正、删除或撤权待处理时，搜索和同步均返回 `MEMORY_PENDING`。不创建或迁移日常主库，不增加使用、执行、学习或唤醒记录。

只查当前可读的 owner 直接原件。事实值必须是单个原件中的逐字字符串，程序只收有完整可见依据的最新 `consistent` 判断，启用作用期后排除存疑和暂停状态。卡片标注 `kind:'fact'` 或 `kind:'belief'`，后者附 `refs[].beliefId` 和适用条件。程序源号用于回查主原件，不能当作成功回单数。真实索引仅存版本引用、检索摘要和分组元数据。每次取卡重新校验版本、原件、授权及有效期，`sourceCount` 只计当次核过的来源。候选用满时，`diverse` 可能只核到一条代表。

多份原件继续使用各自唯一的业务键。如果确属同类，可在事实 `tags` 写一个 `knowledge:group:分类名`，例外另加 `knowledge:exception`。分类名用简短的公开名称。仅在合并视图使用分类键，原键保存在 `refs[].key`。只有原文除事实值之外仅含该单号和标点时才剥去单号，其他限定语保留。不同条件、有效期或例外标记不会合并。分类只影响展示，不修改长期事实的唯一性约束。
